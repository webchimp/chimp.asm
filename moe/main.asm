; ============================================================================
; main.asm — llm-asm-moe CLI entry point (_start)
; M1 commands: -m FILE --info | --tokenize TEXT
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern model3_init
extern sys_exit_group
extern str_len
extern str_eq
extern write_cstr
extern write_u64
extern tok_encode_bpe

%define MAX_TOK_TEXT 65536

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
    mov     r14, [r13 + rbx*8]

    mov     rdi, r14
    lea     rsi, [rel flg_m]
    call    str_eq
    test    eax, eax
    jz      .chk_info
    inc     rbx
    cmp     rbx, r12
    jae     .usage
    mov     rax, [r13 + rbx*8]
    mov     [rel opt_model], rax
    jmp     .arg_next

.chk_info:
    mov     rdi, r14
    lea     rsi, [rel flg_info]
    call    str_eq
    test    eax, eax
    jz      .chk_tok
    mov     dword [rel opt_info], 1
    jmp     .arg_next

.chk_tok:
    mov     rdi, r14
    lea     rsi, [rel flg_tok]
    call    str_eq
    test    eax, eax
    jz      .usage
    inc     rbx
    cmp     rbx, r12
    jae     .usage
    mov     rax, [r13 + rbx*8]
    mov     [rel opt_tok_text], rax

.arg_next:
    inc     rbx
    jmp     .arg_lp

.args_done:
    mov     rdi, [rel opt_model]
    test    rdi, rdi
    jz      .usage
    xor     esi, esi                    ; --info / --tokenize do not need MAP_POPULATE
    call    model3_init
    test    rax, rax
    jz      .loaded
    mov     rdi, rax
    call    report_load_error           ; does not return

.loaded:
    cmp     dword [rel opt_info], 0
    je      .no_info
    call    print_info
.no_info:
    cmp     qword [rel opt_tok_text], 0
    je      .exit_ok
    call    print_tokens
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
; void print_tokens(void) — "tokens=" + comma-separated BPE ids of opt_tok_text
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
    call    tok_encode_bpe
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
    mov     esi, [r14 + r13*4]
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
msg_usage:    db "uso: asm-moe -m MODELO.asmbin [--info] [--tokenize TEXTO]", 10, 0
msg_cpu:      db "error: este CPU no tiene AVX2 + FMA + F16C", 10, 0
msg_err_open: db "error: no se pudo abrir ", 0
msg_err_hdr:  db "error: no es un .asmbin v3 válido o está truncado: ", 0
msg_err_mmap: db "error: falló mmap (¿falta memoria? revisa .wslconfig): ", 0

section .bss
alignb 8
opt_model:    resq 1
opt_tok_text: resq 1
opt_info:     resd 1
alignb 64
tok_buf:      resd MAX_TOK_TEXT
