; ============================================================================
; test_kernels.asm — stdin/stdout harness for moe/kquants.asm (driven by
; tests/tools/test_kernels.py). Input: u32 op, u32 type, u32 K, u32 nrows, payload.
; Exit codes: 0 ok, 1 unknown op, 2 input shorter than the 16-byte header,
; 3 failed write of the result.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern sys_write_all
extern sys_exit_group
extern quantize_q8_k
extern dequant_row_q4_k
extern matmul_kq_range
extern gemv_f32_range
extern router_topk
extern job_reset
extern job_add_kq
extern job_run_range
extern pool_init
extern pool_run
extern pool_shutdown
extern pool_size
extern sys_clock_ns
extern sample_logits
extern rng_seed
extern pretok_end
extern f16_store_row
extern dot_f32_f16
extern saxpy_f16
extern g_ctx

%define IN_MAX  (96 * 1024 * 1024)
%define OUT_MAX (16 * 1024 * 1024)
%define XQ_MAX  (1024 * 1024)

section .text
global _start

; uint64 read_all(void *buf, uint64 cap) — reads stdin until EOF, returns bytes read
read_all:
    push    rbx
    push    r12
    push    r13
    mov     rbx, rdi
    mov     r12, rsi
    xor     r13d, r13d
.lp:
    cmp     r13, r12
    jae     .done
    xor     edi, edi
    lea     rsi, [rbx + r13]
    mov     rdx, r12
    sub     rdx, r13
    mov     eax, SYS_read
    syscall
    cmp     rax, -4                     ; EINTR
    je      .lp
    test    rax, rax
    jle     .done
    add     r13, rax
    jmp     .lp
.done:
    mov     rax, r13
    pop     r13
    pop     r12
    pop     rbx
    ret

_start:
    and     rsp, -16
    ; op 7 builds descriptors with absolute addresses: job_add_kq adds CTX_MMAP_BASE
    lea     rax, [rel g_ctx]
    mov     qword [rax + CTX_MMAP_BASE], 0
    lea     rdi, [rel inbuf]
    mov     rsi, IN_MAX
    call    read_all
    cmp     rax, 16
    jae     .have_hdr
    mov     edi, 2
    call    sys_exit_group
.have_hdr:
    lea     r15, [rel inbuf]
    mov     eax, [r15]                  ; op
    mov     r12d, [r15 + 4]             ; type
    mov     r13d, [r15 + 8]             ; K
    mov     r14d, [r15 + 12]            ; nrows
    lea     rbx, [r15 + 16]             ; payload

    cmp     eax, 1
    je      .op_quant
    cmp     eax, 2
    je      .op_dq4
    cmp     eax, 3
    je      .op_matmul
    cmp     eax, 4
    je      .op_gemv
    cmp     eax, 5
    je      .op_range
    cmp     eax, 6
    je      .op_router
    cmp     eax, 7
    je      .op_job
    cmp     eax, 8
    je      .op_pool
    cmp     eax, 9
    je      .op_bench
    cmp     eax, 10
    je      .op_sample
    cmp     eax, 11
    je      .op_pretok
    cmp     eax, 12
    je      .op_f16
    mov     edi, 1
    call    sys_exit_group

.op_quant:
    mov     rdi, rbx
    lea     rsi, [rel outbuf]
    mov     rdx, r13
    call    quantize_q8_k
    mov     rdx, r13
    shr     rdx, 8
    imul    rdx, rdx, Q8K_BLOCK_BYTES
    jmp     .write

.op_dq4:
    mov     rdi, rbx
    lea     rsi, [rel outbuf]
    mov     rdx, r13
    call    dequant_row_q4_k
    lea     rdx, [r13*4]
    jmp     .write

.op_matmul:
    mov     rdi, rbx                    ; x f32[K]
    lea     rsi, [rel xqbuf]
    mov     rdx, r13
    call    quantize_q8_k
    mov     rax, r13
    shr     rax, 8
    mov     ecx, Q4K_BLOCK_BYTES
    cmp     r12d, GT_Q6_K
    jne     .rb
    mov     ecx, Q6K_BLOCK_BYTES
.rb:
    imul    eax, ecx
    mov     edx, eax                    ; row_bytes
    lea     rdi, [rbx + r13*4]          ; W follows x
    mov     esi, r12d                   ; type
    lea     rcx, [rel xqbuf]
    lea     r8, [rel outbuf]
    mov     r9, r13                     ; K
    push    r14                         ; r1 = nrows (8th arg)
    push    0                           ; r0 = 0     (7th arg)
    call    matmul_kq_range
    add     rsp, 16
    lea     rdx, [r14*4]
    jmp     .write

; op 5: matmul over [r0, r1). Payload: u32 r0, u32 r1, f32 x[K], rows of `type`.
; The whole out buffer (nrows floats) is pre-filled with 0x7FC0DEAD and written
; back in full, so the caller can check rows outside [r0, r1) stay untouched.
.op_range:
    lea     rdi, [rel outbuf]
    mov     ecx, r14d
    mov     eax, 0x7FC0DEAD
    rep stosd
    mov     r10d, [rbx]                 ; r0
    mov     r11d, [rbx + 4]             ; r1
    add     rbx, 8                      ; x
    mov     rdi, rbx
    lea     rsi, [rel xqbuf]
    mov     rdx, r13
    push    r10                         ; caller-saved: keep across the call
    push    r11
    call    quantize_q8_k
    pop     r11
    pop     r10
    mov     rax, r13
    shr     rax, 8
    mov     ecx, Q4K_BLOCK_BYTES
    cmp     r12d, GT_Q6_K
    jne     .rb2
    mov     ecx, Q6K_BLOCK_BYTES
.rb2:
    imul    eax, ecx
    mov     edx, eax                    ; row_bytes
    lea     rdi, [rbx + r13*4]          ; W follows x
    mov     esi, r12d
    lea     rcx, [rel xqbuf]
    lea     r8, [rel outbuf]
    mov     r9, r13
    push    r11                         ; r1 (8th arg)
    push    r10                         ; r0 (7th arg)
    call    matmul_kq_range
    add     rsp, 16
    lea     rdx, [r14*4]
    jmp     .write

.op_gemv:
    lea     rdi, [rbx + r13*4]          ; W f32[nrows*K] follows x
    mov     rsi, rbx                    ; x
    lea     rdx, [rel outbuf]
    mov     rcx, r13
    xor     r8d, r8d
    mov     r9, r14
    call    gemv_f32_range
    lea     rdx, [r14*4]
    jmp     .write

; op 6: router_topk. type = normalize flag, K = n_experts, nrows = k.
; Payload: f32 logits[n]. Output: u32 idx[k], f32 w[k].
.op_router:
    mov     rdi, rbx
    mov     rsi, r13
    mov     rdx, r14
    lea     rcx, [rel outbuf]
    lea     r8, [rcx + r14 * 4]
    mov     r9, r12
    call    router_topk
    lea     rdx, [r14 * 8]
    jmp     .write

; op 7: segment job. type = n_threads (0: job_run_range(g0, g1) without the pool),
; nrows = number of segments. Payload: u32 g0, u32 g1, then per segment:
; u32 type, u32 K, u32 rows, u32 0, f32 x[K], rows * row_bytes weight bytes.
; Segment s writes global rows [base_s, base_s + rows_s) of the output, which is
; pre-filled with 0x7FC0DEAD and written back in full (total rows floats).
.op_job:
    mov     [rel j_thr], r12
    mov     eax, [rbx]
    mov     [rel j_g0], rax
    mov     eax, [rbx + 4]
    mov     [rel j_g1], rax
    add     rbx, 8
    lea     rbp, [rel jobbuf]
    mov     rdi, rbp
    call    job_reset
    lea     rax, [rel xqbuf]
    mov     [rel j_xq], rax
    xor     r12d, r12d                  ; global base of the next segment
.js_lp:
    test    r14, r14
    jz      .js_done
    mov     r13d, [rbx + 4]             ; K
    lea     rdi, [rbx + 16]
    mov     rsi, [rel j_xq]
    mov     rdx, r13
    call    quantize_q8_k
    ; descriptor with an absolute offset: _start set CTX_MMAP_BASE = 0
    lea     rax, [rbx + 16 + r13 * 4]
    mov     [rel j_desc + TD_OFFSET], rax
    mov     eax, [rbx]
    mov     [rel j_desc + TD_TYPE], eax
    mov     rcx, r13
    shr     rcx, 8
    mov     edx, Q4K_BLOCK_BYTES
    cmp     eax, GT_Q6_K
    jne     .js_rb
    mov     edx, Q6K_BLOCK_BYTES
.js_rb:
    imul    ecx, edx
    mov     [rel j_desc + TD_ROW_BYTES], ecx
    mov     rdi, rbp
    lea     rsi, [rel j_desc]
    xor     edx, edx
    mov     ecx, [rbx + 8]              ; rows
    mov     r8, [rel j_xq]
    lea     r9, [rel outbuf]
    lea     r9, [r9 + r12 * 4]
    call    job_add_kq
    mov     eax, [rbx + 8]
    add     r12, rax
    mov     rax, r13
    shr     rax, 8
    imul    rax, rax, Q8K_BLOCK_BYTES
    add     [rel j_xq], rax
    mov     eax, [rbx + 8]
    imul    eax, [rel j_desc + TD_ROW_BYTES]
    lea     rbx, [rbx + 16 + r13 * 4]
    add     rbx, rax
    dec     r14
    jmp     .js_lp
.js_done:
    lea     rdi, [rel outbuf]
    mov     rcx, r12
    mov     eax, 0x7FC0DEAD
    rep stosd
    mov     rax, [rel j_thr]
    test    rax, rax
    jnz     .js_pool
    mov     rdi, rbp
    mov     rsi, [rel j_g0]
    mov     rdx, [rel j_g1]
    call    job_run_range
    jmp     .js_out
.js_pool:
    mov     rdi, rax
    call    pool_init
    mov     rdi, rbp
    call    pool_run
    call    pool_shutdown
.js_out:
    lea     rdx, [r12 * 4]
    jmp     .write

; op 8: pool size. type = threads requested; output: u64 threads the pool runs with.
.op_pool:
    mov     rdi, r12
    call    pool_init
    call    pool_size
    mov     [rel outbuf], rax
    call    pool_shutdown
    mov     edx, 8
    jmp     .write

; op 9: kernel timing. type, K, nrows as in op 3; payload: u32 reps, f32 x[K], rows.
; Runs matmul_kq_range over all rows `reps` times; output: u64 elapsed ns.
.op_bench:
    mov     ebp, [rbx]                  ; reps
    add     rbx, 4
    mov     rdi, rbx
    lea     rsi, [rel xqbuf]
    mov     rdx, r13
    call    quantize_q8_k
    mov     rax, r13
    shr     rax, 8
    mov     ecx, Q4K_BLOCK_BYTES
    cmp     r12d, GT_Q6_K
    jne     .bn_rb
    mov     ecx, Q6K_BLOCK_BYTES
.bn_rb:
    imul    eax, ecx
    mov     r15d, eax                   ; row_bytes
    call    sys_clock_ns
    mov     [rel j_g0], rax
.bn_lp:
    lea     rdi, [rbx + r13 * 4]
    mov     esi, r12d
    mov     edx, r15d
    lea     rcx, [rel xqbuf]
    lea     r8, [rel outbuf]
    mov     r9, r13
    push    r14
    push    0
    call    matmul_kq_range
    add     rsp, 16
    dec     ebp
    jnz     .bn_lp
    call    sys_clock_ns
    sub     rax, [rel j_g0]
    mov     [rel outbuf], rax
    mov     edx, 8
    jmp     .write

; op 10: sample_logits. K = n (vocabulary), nrows = draws. Payload: f32 temp,
; f32 top_p, u64 seed, f32 logits[K]. Output: u32 token[draws], then the f32 probs[K]
; that sample_logits left (softmax of logits / temp; untouched when temp = 0).
.op_sample:
    lea     rdi, [rel j_g0]             ; rng state
    mov     rsi, [rbx + 8]
    call    rng_seed
    xor     ebp, ebp
.smp_lp:
    cmp     rbp, r14
    jae     .smp_done
    lea     rdi, [rbx + 16]
    lea     rsi, [rel outbuf]
    lea     rsi, [rsi + r14 * 4]        ; probs (+ candidate scratch) after the tokens
    mov     rdx, r13
    vmovss  xmm0, [rbx]
    vmovss  xmm1, [rbx + 4]
    lea     rcx, [rel j_g0]
    call    sample_logits
    lea     rcx, [rel outbuf]
    mov     [rcx + rbp * 4], eax
    inc     rbp
    jmp     .smp_lp
.smp_done:
    lea     rdx, [r13 + r14]
    shl     rdx, 2
    jmp     .write

; op 11: pre-tokenizer. K = text bytes, payload = text. Output: u32 end of every
; chunk (pretok_end from 0 until K).
.op_pretok:
    xor     ebp, ebp                    ; position
    xor     r12d, r12d                  ; chunks
.pt_lp:
    cmp     rbp, r13
    jae     .pt_done
    mov     rdi, rbx
    mov     rsi, r13
    mov     rdx, rbp
    call    pretok_end
    mov     rbp, rax
    lea     rcx, [rel outbuf]
    mov     [rcx + r12 * 4], eax
    inc     r12
    jmp     .pt_lp
.pt_done:
    lea     rdx, [r12 * 4]
    jmp     .write

; op 12: f16 kernels of the KV cache. K = n (multiple of 32). Payload: f32 a[n],
; f32 x[n], f32 alpha. Output: u16 x16[n] (f16_store_row of x), f32 dot_f32_f16(a, x16),
; f32 y[n] = a + alpha * x16 (saxpy_f16).
.op_f16:
    lea     rdi, [rel outbuf]
    lea     rsi, [rbx + r13 * 4]
    mov     rdx, r13
    call    f16_store_row
    mov     rdi, rbx
    lea     rsi, [rel outbuf]
    mov     rdx, r13
    call    dot_f32_f16
    lea     rax, [rel outbuf]
    lea     rbp, [rax + r13 * 2]        ; dot slot (4-aligned: n % 32 == 0)
    vmovss  [rbp], xmm0
    lea     rdi, [rbp + 4]
    mov     rsi, rbx
    lea     rcx, [r13 * 4]
    rep movsb                           ; y = a
    lea     rdi, [rbp + 4]
    lea     rsi, [rel outbuf]
    mov     rdx, r13
    lea     rax, [rbx + r13 * 8]
    vmovss  xmm0, [rax]                 ; alpha
    call    saxpy_f16
    imul    rdx, r13, 6
    add     rdx, 4
    jmp     .write

.write:
    mov     edi, 1
    lea     rsi, [rel outbuf]
    call    sys_write_all
    xor     edi, edi
    test    rax, rax
    jns     .exit
    mov     edi, 3
.exit:
    call    sys_exit_group

section .bss
alignb 64
inbuf:  resb IN_MAX
outbuf: resb OUT_MAX
xqbuf:  resb XQ_MAX
alignb 64
jobbuf: resb JOB_SIZE
alignb 8
j_thr:  resq 1
j_g0:   resq 1
j_g1:   resq 1
j_xq:   resq 1
j_desc: resb TT_ENTRY
