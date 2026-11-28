; ============================================================================
; jobs.asm — segment jobs (design spec section 7). A job is a list of segments
; (JOB_* / SEG_* in moe_constants.inc); its rows are numbered globally in segment
; order. job_run_range computes any global sub-range, so the pool can split a job
; among threads while each row is still computed by exactly one kernel call.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern matmul_kq_range
extern gqa_attn_range

section .text

global job_reset
global job_add_kq
global job_add_attn
global job_run_range

; ----------------------------------------------------------------------------
; void job_reset(void *job) — no segments, JOB_TOTAL = 0
; ----------------------------------------------------------------------------
job_reset:
    mov     qword [rdi + JOB_NSEG], 0
    mov     qword [rdi + JOB_TOTAL], 0
    ret

; ----------------------------------------------------------------------------
; void job_add_kq(void *job, const void *desc, uint64 expert, uint64 rows,
;                 const void *xq, float *out)
; rdi = job, rsi = tensor descriptor (TD_* layout: offset in the file, type, row_bytes),
; rdx = expert index (0 for dense tensors), rcx = rows of one expert (or of the matrix),
; r8 = Q8_K input, r9 = f32 out[rows].
; Appends a SEG_KQ segment with W = CTX_MMAP_BASE + offset + expert * rows * row_bytes and
; K = row_bytes / block_bytes * 256 (Q4_K 144 B, Q6_K 210 B; any other type: row_bytes / 4,
; and matmul_kq_range writes NaN). The caller keeps JOB_NSEG <= JOB_MAX_SEGS.
; ----------------------------------------------------------------------------
job_add_kq:
    mov     rax, [rdi + JOB_NSEG]
    lea     r10, [rax + 1]
    mov     [rdi + JOB_NSEG], r10
    shl     rax, 6                      ; * SEG_SIZE
    lea     r10, [rdi + JOB_SEGS + rax]
    add     [rdi + JOB_TOTAL], rcx
    mov     dword [r10 + SEG_KIND], SEG_KQ
    mov     eax, [rsi + TD_TYPE]
    mov     [r10 + SEG_TYPE], eax
    mov     r11d, [rsi + TD_ROW_BYTES]
    mov     [r10 + SEG_ROW_BYTES], r11d
    mov     [r10 + SEG_X], r8
    mov     [r10 + SEG_OUT], r9
    mov     [r10 + SEG_ROWS], rcx
    imul    rdx, rcx                    ; expert * rows
    imul    rdx, r11                    ; * row_bytes
    add     rdx, [rsi + TD_OFFSET]
    lea     r8, [rel g_ctx]
    add     rdx, [r8 + CTX_MMAP_BASE]
    mov     [r10 + SEG_W], rdx
    mov     r8d, Q4K_BLOCK_BYTES
    cmp     eax, GT_Q4_K
    je      .k_blocks
    mov     r8d, Q6K_BLOCK_BYTES
    cmp     eax, GT_Q6_K
    je      .k_blocks
    shr     r11, 2
    mov     [r10 + SEG_K], r11
    ret
.k_blocks:
    mov     rax, r11
    xor     edx, edx
    div     r8
    shl     rax, 8
    mov     [r10 + SEG_K], rax
    ret

; ----------------------------------------------------------------------------
; void job_add_attn(void *job, uint64 layer_kv_base, uint64 pos, uint64 heads)
; rdi = job, rsi = layer * CTX3_KV_LAYER_STRIDE, rdx = pos, rcx = number of heads.
; Appends a SEG_ATTN segment; SEG_X = CTX3_ATT_PACK (gqa ratio and 1/sqrt(head_dim)).
; ----------------------------------------------------------------------------
job_add_attn:
    mov     rax, [rdi + JOB_NSEG]
    lea     r10, [rax + 1]
    mov     [rdi + JOB_NSEG], r10
    shl     rax, 6
    lea     r10, [rdi + JOB_SEGS + rax]
    add     [rdi + JOB_TOTAL], rcx
    mov     dword [r10 + SEG_KIND], SEG_ATTN
    mov     [r10 + SEG_W], rsi
    mov     [r10 + SEG_ARG], rdx
    mov     [r10 + SEG_ROWS], rcx
    lea     r8, [rel g_ctx]
    mov     rax, [r8 + CTX3_ATT_PACK]
    mov     [r10 + SEG_X], rax
    ret

; ----------------------------------------------------------------------------
; void job_run_range(const void *job, uint64 g0, uint64 g1)
; rdi = job, rsi = g0, rdx = g1. Computes the global rows [g0, g1): segment s owns
; [base_s, base_s + rows_s) with base_s = sum of the earlier SEG_ROWS, and runs its
; local rows [max(g0, base_s), min(g1, base_s + rows_s)) - base_s. Rows outside
; [g0, g1) are not touched.
; ----------------------------------------------------------------------------
job_run_range:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8                      ; 48 + 8 + 8 (ret) = 64: aligned
    mov     rbx, rdi
    mov     r12, rsi                    ; g0
    mov     r13, rdx                    ; g1
    lea     r14, [rbx + JOB_SEGS]       ; segment
    mov     r15, [rbx + JOB_NSEG]       ; segments left
    xor     ebp, ebp                    ; base of this segment
.seg_lp:
    test    r15, r15
    jz      .done
    cmp     rbp, r13
    jae     .done                       ; the rest starts at or after g1
    mov     rcx, rbp
    add     rcx, [r14 + SEG_ROWS]       ; end of this segment
    mov     rdx, r12
    cmp     rdx, rbp
    jae     .lo_ok
    mov     rdx, rbp
.lo_ok:
    mov     r8, r13
    cmp     r8, rcx
    jbe     .hi_ok
    mov     r8, rcx
.hi_ok:
    cmp     rdx, r8
    jae     .next                       ; empty intersection
    sub     rdx, rbp                    ; local a
    sub     r8, rbp                     ; local b
    mov     eax, [r14 + SEG_KIND]
    cmp     eax, SEG_KQ
    jne     .not_kq
    ; matmul_kq_range(W, type, row_bytes, xq, out, K, a, b): a, b on the stack
    sub     rsp, 16
    mov     [rsp], rdx
    mov     [rsp + 8], r8
    mov     rdi, [r14 + SEG_W]
    mov     esi, [r14 + SEG_TYPE]
    mov     edx, [r14 + SEG_ROW_BYTES]
    mov     rcx, [r14 + SEG_X]
    mov     r8, [r14 + SEG_OUT]
    mov     r9, [r14 + SEG_K]
    call    matmul_kq_range
    add     rsp, 16
    jmp     .next
.not_kq:
    cmp     eax, SEG_ATTN
    jne     .next
    ; gqa_attn_range(layer_kv_base, pos, packed, h0, h1)
    mov     rcx, rdx
    mov     rdi, [r14 + SEG_W]
    mov     rsi, [r14 + SEG_ARG]
    mov     rdx, [r14 + SEG_X]
    call    gqa_attn_range
.next:
    add     rbp, [r14 + SEG_ROWS]
    add     r14, SEG_SIZE
    dec     r15
    jmp     .seg_lp
.done:
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret
