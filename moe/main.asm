; ============================================================================
; main.asm — llm-asm-moe CLI entry point (_start)
;   -m FILE [--info] [--tokenize TEXT]
;   -m FILE -p TEXT [-n N] [--ctx N] [-t N] [--dump FILE]   greedy generation
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern model3_init
extern model3_alloc
extern model3_populate
extern moe_forward
extern pool_init
extern pool_shutdown
extern pool_size
extern dump_open
extern sys_exit_group
extern str_len
extern str_eq
extern parse_u64
extern write_cstr
extern write_u64
extern tok_encode
extern tok_write_stdout
extern argmax_f32
extern sys_clock_ns
extern write_f64_2dp

%define MAX_TOK_TEXT     65536
%define DEFAULT_N_GEN    256
%define DEFAULT_THREADS  8
%define MAX_NUM_DIGITS   7              ; -n / --ctx / -t: enough for MAX_CTX (1048576)

%define OPT_BOOL 0
%define OPT_STR  1
%define OPT_NUM  2

section .text

global _start

_start:
    mov     r12, [rsp]                  ; argc
    lea     r13, [rsp + 8]              ; argv
    and     rsp, -16

    call    cpu_check
    test    eax, eax
    jnz     .cpu_ok
    mov     edi, 2
    lea     rsi, [rel msg_cpu]
    call    write_cstr
    mov     edi, EXIT_CPU
    call    sys_exit_group
.cpu_ok:

    mov     rbx, 1
.arg_lp:
    cmp     rbx, r12
    jae     .args_done
    mov     r14, [r13 + rbx * 8]
    lea     r15, [rel opt_tab]
.tab_lp:
    mov     rsi, [r15]
    test    rsi, rsi
    jz      .usage                      ; unknown argument
    mov     rdi, r14
    call    str_eq
    test    eax, eax
    jnz     .match
    add     r15, 24
    jmp     .tab_lp
.match:
    mov     rbp, [r15 + 16]             ; destination
    mov     rax, [r15 + 8]              ; kind
    cmp     rax, OPT_BOOL
    jne     .has_value
    mov     qword [rbp], 1
    jmp     .arg_next
.has_value:
    inc     rbx
    cmp     rbx, r12
    jae     .usage                      ; flag without its value
    mov     rdi, [r13 + rbx * 8]
    cmp     rax, OPT_STR
    jne     .number
    mov     [rbp], rdi
    jmp     .arg_next
.number:
    movzx   eax, byte [rdi]
    sub     eax, '0'
    cmp     eax, 9
    ja      .usage                      ; must start with a digit
    mov     r14, rdi                    ; (flag string no longer needed)
    call    parse_u64                   ; leaves rdi at the first non-digit
    cmp     byte [rdi], 0
    jne     .usage
    mov     rcx, rdi
    sub     rcx, r14                    ; digits
    cmp     rcx, MAX_NUM_DIGITS
    ja      .usage                      ; more than 7 digits: parse_u64 could wrap around
    test    rax, rax
    jz      .usage                      ; -n / --ctx / -t must be >= 1
    mov     [rbp], rax
.arg_next:
    inc     rbx
    jmp     .arg_lp

.args_done:
    cmp     qword [rel opt_threads], MAX_THREADS
    ja      .usage
    cmp     qword [rel opt_ctx], MAX_CTX
    ja      .usage
    mov     rdi, [rel opt_model]
    test    rdi, rdi
    jz      .usage
    call    model3_init                 ; no MAP_POPULATE: generate pre-faults later
    test    rax, rax
    jz      .loaded
    mov     rdi, rax
    call    report_load_error           ; does not return

.loaded:
    cmp     qword [rel opt_info], 0
    je      .no_info
    call    print_info
.no_info:
    cmp     qword [rel opt_tok_text], 0
    je      .no_tok
    call    print_tokens
.no_tok:
    cmp     qword [rel opt_prompt], 0
    je      .exit_ok
    call    generate
.exit_ok:
    xor     edi, edi
    call    sys_exit_group

.usage:
    mov     edi, 2
    lea     rsi, [rel msg_usage]
    call    write_cstr
    mov     edi, EXIT_USAGE
    call    sys_exit_group

; ----------------------------------------------------------------------------
; int cpu_check(void) -> eax = 1 if AVX2 + FMA + F16C (+ OS YMM state) are available
; ----------------------------------------------------------------------------
cpu_check:
    push    rbx
    xor     eax, eax
    cpuid                               ; eax = highest standard leaf
    cmp     eax, 7
    jb      .no
    mov     eax, 1
    cpuid
    mov     r8d, ecx
    and     r8d, (1 << 12) | (1 << 27) | (1 << 28) | (1 << 29)   ; FMA, OSXSAVE, AVX, F16C
    cmp     r8d, (1 << 12) | (1 << 27) | (1 << 28) | (1 << 29)
    jne     .no
    xor     ecx, ecx
    xgetbv
    and     eax, 6                      ; XMM + YMM state enabled by the OS
    cmp     eax, 6
    jne     .no
    mov     eax, 7
    xor     ecx, ecx
    cpuid
    test    ebx, 1 << 5                 ; AVX2
    jz      .no
    mov     eax, 1
    pop     rbx
    ret
.no:
    xor     eax, eax
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void report_load_error(int64 code) — prints a message and exits; never returns
; (clobbers r12, r14, r15: fine because it does not return)
; ----------------------------------------------------------------------------
report_load_error:
    sub     rsp, 8
    mov     r12, rdi
    lea     r14, [rel msg_err_mmap]
    mov     r15d, EXIT_MMAP
    cmp     r12, ERR_OPEN
    jne     .not_open
    lea     r14, [rel msg_err_open]
    mov     r15d, EXIT_OPEN
.not_open:
    cmp     r12, ERR_HEADER
    jne     .print
    lea     r14, [rel msg_err_hdr]
    mov     r15d, EXIT_HEADER
.print:
    mov     edi, 2
    mov     rsi, r14
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rel opt_model]
    call    write_cstr
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
    mov     edi, r15d
    call    sys_exit_group

; ----------------------------------------------------------------------------
; void fail(const char *msg, const char *arg, int code) — "msg" + arg + "\n" on stderr,
; exit(code). arg may be 0. Never returns.
; ----------------------------------------------------------------------------
fail:
    and     rsp, -16
    mov     rbx, rsi
    mov     r12d, edx
    mov     rsi, rdi
    mov     edi, 2
    call    write_cstr
    test    rbx, rbx
    jz      .nl
    mov     edi, 2
    mov     rsi, rbx
    call    write_cstr
.nl:
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
    mov     edi, r12d
    call    sys_exit_group

; ----------------------------------------------------------------------------
; void generate(void) — -p: tokenizes the prompt (raw, no chat template), runs it
; through moe_forward one token at a time, then greedy decoding: prints each token
; to stdout until EOS (CTX_EOS_1 / CTX_EOS_2), -n tokens or a full context.
; --bench: EOS does not stop the loop, and the time of the generation forward passes
; (prefill excluded) goes to stderr as
; "bench: prompt=P forwards=F threads=T ms=M tok_s=X.XX".
; ----------------------------------------------------------------------------
generate:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8                      ; 48 + 8 + 8 (ret) = 64: aligned
    lea     rbx, [rel g_ctx]

    mov     rdi, [rel opt_ctx]
    call    model3_alloc
    test    rax, rax
    jz      .alloc_ok
    lea     rdi, [rel msg_err_arena]
    xor     esi, esi
    mov     edx, EXIT_MMAP
    call    fail
.alloc_ok:
    mov     rdi, [rel opt_threads]
    call    pool_init
    mov     rdi, [rel opt_dump]
    test    rdi, rdi
    jz      .no_dump
    call    dump_open
    test    rax, rax
    jns     .no_dump
    lea     rdi, [rel msg_err_dump]
    mov     rsi, [rel opt_dump]
    mov     edx, EXIT_OPEN
    call    fail
.no_dump:
    mov     rdi, [rel opt_prompt]
    call    str_len
    cmp     rax, MAX_TOK_TEXT
    jbe     .len_ok
    lea     rdi, [rel msg_err_long]
    xor     esi, esi
    mov     edx, EXIT_USAGE
    call    fail
.len_ok:
    mov     rsi, rax
    mov     rdi, [rel opt_prompt]
    lea     rdx, [rel tok_buf]
    mov     rcx, MAX_TOK_TEXT
    call    tok_encode
    mov     r12, rax                    ; prompt tokens
    test    r12, r12
    jnz     .not_empty
    lea     rdi, [rel msg_err_empty]
    xor     esi, esi
    mov     edx, EXIT_USAGE
    call    fail
.not_empty:
    cmp     r12, [rbx + CTX_MAX_SEQ]
    jbe     .fits
    lea     rdi, [rel msg_err_fit]
    xor     esi, esi
    mov     edx, EXIT_USAGE
    call    fail
.fits:
    call    model3_populate             ; all validated: now read the 18.6 GB
    test    rax, rax
    jz      .populated
    mov     rdi, rax
    call    report_load_error
.populated:
    xor     r13d, r13d                  ; pos
.prefill:
    lea     rax, [rel tok_buf]
    mov     edi, [rax + r13 * 4]
    mov     rsi, r13
    lea     rax, [r12 - 1]
    xor     edx, edx
    cmp     r13, rax
    sete    dl                          ; logits only for the last prompt token
    call    moe_forward
    inc     r13
    cmp     r13, r12
    jb      .prefill
    call    next_token
    mov     r14, rax                    ; next token
    xor     r15d, r15d                  ; tokens printed
    xor     ebp, ebp                    ; generation forward passes
    call    sys_clock_ns
    mov     [rel t_gen0], rax
.gen_lp:
    cmp     r15, [rel opt_n]
    jae     .gen_done
    cmp     qword [rel opt_bench], 0
    jne     .emit                       ; --bench: fixed length
    cmp     r14, [rbx + CTX_EOS_1]
    je      .gen_done
    cmp     r14, [rbx + CTX_EOS_2]
    je      .gen_done
.emit:
    mov     rdi, r14
    call    tok_write_stdout
    inc     r15
    cmp     r15, [rel opt_n]
    jae     .gen_done                   ; the last token needs no forward pass
    cmp     r13, [rbx + CTX_MAX_SEQ]
    jae     .ctx_full
    mov     rdi, r14
    mov     rsi, r13
    mov     edx, 1
    call    moe_forward
    inc     r13
    inc     rbp
    call    next_token
    mov     r14, rax
    jmp     .gen_lp
.ctx_full:
    mov     edi, 2
    lea     rsi, [rel msg_ctx_full]
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rbx + CTX_MAX_SEQ]
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel msg_ctx_full2]
    call    write_cstr
.gen_done:
    call    sys_clock_ns
    sub     rax, [rel t_gen0]
    mov     r14, rax                    ; ns of the generation forward passes
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    cmp     qword [rel opt_bench], 0
    je      .no_bench
    mov     edi, 2
    lea     rsi, [rel s_bench_p]
    call    write_cstr
    mov     edi, 2
    mov     rsi, r12
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_f]
    call    write_cstr
    mov     edi, 2
    mov     rsi, rbp
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_t]
    call    write_cstr
    call    pool_size
    mov     edi, 2
    mov     rsi, rax
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_ms]
    call    write_cstr
    mov     rax, r14
    xor     edx, edx
    mov     ecx, 1000000
    div     rcx
    mov     edi, 2
    mov     rsi, rax
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_ts]
    call    write_cstr
    vcvtsi2sd xmm0, xmm0, rbp
    vmulsd  xmm0, xmm0, [rel d_1e9]
    vcvtsi2sd xmm1, xmm1, r14
    vdivsd  xmm0, xmm0, xmm1            ; forwards per second
    mov     edi, 2
    call    write_f64_2dp
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
.no_bench:
    call    pool_shutdown
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

; uint64 next_token(void) -> greedy argmax of CTX_BUF_LOGITS
next_token:
    sub     rsp, 8
    lea     rax, [rel g_ctx]
    mov     rdi, [rax + CTX_BUF_LOGITS]
    mov     rsi, [rax + CTX_VOCAB_SIZE]
    call    argmax_f32
    add     rsp, 8
    ret

; ----------------------------------------------------------------------------
; void print_info(void) — key=value lines, then one line per layer with tensor types
; ----------------------------------------------------------------------------
print_info:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48 -> aligned

    lea     rbx, [rel info_tab]
.kv_lp:
    mov     rsi, [rbx]
    test    rsi, rsi
    jz      .layers
    mov     edi, 1
    call    write_cstr
    mov     rax, [rbx + 8]
    lea     rcx, [rel g_ctx]
    mov     rsi, [rcx + rax]
    mov     edi, 1
    call    write_u64
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    add     rbx, 16
    jmp     .kv_lp

.layers:
    lea     rax, [rel g_ctx]
    mov     r12, [rax + CTX3_TT_PTR]
    mov     r13, [rax + CTX_N_LAYERS]
    xor     r14d, r14d                  ; layer index
.l_lp:
    cmp     r14, r13
    jae     .done
    mov     edi, 1
    lea     rsi, [rel s_layer]
    call    write_cstr
    mov     edi, 1
    mov     rsi, r14
    call    write_u64
    mov     edi, 1
    lea     rsi, [rel s_types]
    call    write_cstr
    xor     r15d, r15d                  ; tensor slot
.t_lp:
    mov     rax, r15
    shl     rax, 4                      ; * TT_ENTRY
    mov     esi, [r12 + rax + TD_TYPE]
    mov     edi, 1
    call    write_u64
    inc     r15
    cmp     r15, TT_N_PER_LAYER
    jae     .t_done
    mov     edi, 1
    lea     rsi, [rel s_comma]
    call    write_cstr
    jmp     .t_lp
.t_done:
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    add     r12, TT_LAYER_STRIDE
    inc     r14
    jmp     .l_lp
.done:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void print_tokens(void) — "tokens=" + comma-separated ids of opt_tok_text
; (tok_encode: Qwen2 pre-tokenizer + BPE, no chat template)
; ----------------------------------------------------------------------------
print_tokens:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15

    mov     rbx, [rel opt_tok_text]
    mov     rdi, rbx
    call    str_len
    mov     rsi, rax
    mov     rdi, rbx
    lea     rdx, [rel tok_buf]
    mov     rcx, MAX_TOK_TEXT
    call    tok_encode
    mov     r12, rax                    ; n tokens

    mov     edi, 1
    lea     rsi, [rel s_tokens]
    call    write_cstr
    xor     r13d, r13d
    lea     r14, [rel tok_buf]
.lp:
    cmp     r13, r12
    jae     .nl
    test    r13, r13
    jz      .no_comma
    mov     edi, 1
    lea     rsi, [rel s_comma]
    call    write_cstr
.no_comma:
    mov     edi, 1
    mov     esi, [r14 + r13 * 4]
    call    write_u64
    inc     r13
    jmp     .lp
.nl:
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

section .data
align 8
; {flag, kind, destination}
opt_tab:
    dq flg_m,    OPT_STR,  opt_model
    dq flg_info, OPT_BOOL, opt_info
    dq flg_tok,  OPT_STR,  opt_tok_text
    dq flg_p,    OPT_STR,  opt_prompt
    dq flg_n,    OPT_NUM,  opt_n
    dq flg_ctx,  OPT_NUM,  opt_ctx
    dq flg_t,    OPT_NUM,  opt_threads
    dq flg_dump, OPT_STR,  opt_dump
    dq flg_bench, OPT_BOOL, opt_bench
    dq 0, 0, 0
opt_n:        dq DEFAULT_N_GEN
opt_threads:  dq DEFAULT_THREADS

info_tab:
    dq s_version,     CTX3_FILE_VER
    dq s_dim,         CTX_DIM
    dq s_n_layers,    CTX_N_LAYERS
    dq s_n_heads,     CTX_N_HEADS
    dq s_n_kv_heads,  CTX_N_KV_HEADS
    dq s_head_dim,    CTX_HEAD_DIM
    dq s_vocab,       CTX_VOCAB_SIZE
    dq s_n_experts,   CTX3_N_EXPERTS
    dq s_n_exp_used,  CTX3_N_EXP_USED
    dq s_expert_ff,   CTX3_EXPERT_FF
    dq s_max_seq,     CTX_MAX_SEQ
    dq s_eos_1,       CTX_EOS_1
    dq s_eos_2,       CTX_EOS_2
    dq s_flags,       CTX3_FLAGS
    dq s_embd_type,   CTX3_EMB_TYPE
    dq s_out_type,    CTX3_OUT_TYPE
    dq s_file_size,   CTX_MMAP_SIZE
    dq 0, 0

section .rodata
flg_m:        db "-m", 0
flg_info:     db "--info", 0
flg_tok:      db "--tokenize", 0
flg_p:        db "-p", 0
flg_n:        db "-n", 0
flg_ctx:      db "--ctx", 0
flg_t:        db "-t", 0
flg_dump:     db "--dump", 0
flg_bench:    db "--bench", 0
s_version:    db "version=", 0
s_dim:        db "dim=", 0
s_n_layers:   db "n_layers=", 0
s_n_heads:    db "n_heads=", 0
s_n_kv_heads: db "n_kv_heads=", 0
s_head_dim:   db "head_dim=", 0
s_vocab:      db "vocab_size=", 0
s_n_experts:  db "n_experts=", 0
s_n_exp_used: db "n_experts_used=", 0
s_expert_ff:  db "expert_ff=", 0
s_max_seq:    db "max_seq_len=", 0
s_eos_1:      db "eos_1=", 0
s_eos_2:      db "eos_2=", 0
s_flags:      db "flags=", 0
s_embd_type:  db "token_embd_type=", 0
s_out_type:   db "output_type=", 0
s_file_size:  db "file_size=", 0
s_layer:      db "layer=", 0
s_types:      db " types=", 0
s_tokens:     db "tokens=", 0
s_comma:      db ",", 0
s_nl:         db 10, 0
msg_usage:    db "uso: asm-moe -m MODELO.asmbin [--info] [--tokenize TEXTO]", 10
              db "     asm-moe -m MODELO.asmbin -p TEXTO [-n N] [--ctx N] [-t N] [--dump ARCHIVO] [--bench]", 10
              db "     -n: tokens a generar (256)  --ctx: contexto (el del modelo)  -t: hilos (8)", 10, 0
msg_cpu:      db "error: este CPU no tiene AVX2 + FMA + F16C", 10, 0
msg_err_open: db "error: no se pudo abrir ", 0
msg_err_hdr:  db "error: no es un .asmbin v3 válido o está truncado: ", 0
msg_err_mmap: db "error: falló mmap (¿falta memoria? revisa .wslconfig): ", 0
msg_err_arena: db "error: no hay memoria para el contexto pedido; prueba con un --ctx menor", 0
msg_err_dump: db "error: no se pudo crear el archivo de --dump: ", 0
msg_err_long: db "error: el prompt es demasiado largo (máximo 65536 bytes)", 0
msg_err_empty: db "error: el prompt está vacío", 0
msg_err_fit:  db "error: el prompt no cabe en el contexto; usa un --ctx mayor", 0
msg_ctx_full: db 10, "aviso: se llenó el contexto (", 0
msg_ctx_full2: db " tokens); se detiene la generación", 10, 0
s_bench_p:    db "bench: prompt=", 0
s_bench_f:    db " forwards=", 0
s_bench_t:    db " threads=", 0
s_bench_ms:   db " ms=", 0
s_bench_ts:   db " tok_s=", 0
align 8
d_1e9:        dq 1.0e9

section .bss
alignb 8
opt_model:    resq 1
opt_tok_text: resq 1
opt_info:     resq 1
opt_prompt:   resq 1
opt_ctx:      resq 1
opt_dump:     resq 1
opt_bench:    resq 1
t_gen0:       resq 1
alignb 64
tok_buf:      resd MAX_TOK_TEXT
