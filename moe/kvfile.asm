; ============================================================================
; kvfile.asm — FNV-1a 64, model identity (prefill spec 10.3) and, from Task 5, SAVE / LOAD
; of the KV cache to a validated .kvc file.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx

section .text

global fnv1a64
global model3_identity

; uint64 fnv1a64(const uint8 *p, uint64 n, uint64 h) -> rax: FNV-1a 64 of n bytes, starting from h
fnv1a64:
    mov     rax, rdx
    test    rsi, rsi
    jz      .done
    mov     r8, FNV_PRIME
.lp:
    movzx   ecx, byte [rdi]
    xor     rax, rcx
    imul    rax, r8
    inc     rdi
    dec     rsi
    jnz     .lp
.done:
    ret

; hash min(64, size - off) bytes at file offset %1 into r15 (r12 = mmap base, r13 = size)
%macro ID_HEAD 1
    mov     rdi, %1
    mov     rsi, r13
    sub     rsi, rdi
    mov     eax, 64
    cmp     rsi, rax
    cmova   rsi, rax
    add     rdi, r12
    mov     rdx, r15
    call    fnv1a64
    mov     r15, rax
%endmacro

; ----------------------------------------------------------------------------
; uint64 model3_identity(void) -> rax, also CTX3_MODEL_ID. FNV-1a 64 of the header, the tensor
; table, the first <= 64 bytes of every tensor (table order, then token_embd, output,
; output_norm) and the last <= 4096 bytes of the file. model3_init checked every offset.
; ----------------------------------------------------------------------------
model3_identity:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8                      ; 48 + 8 + 8 (ret) = 64: aligned
    lea     rbx, [rel g_ctx]
    mov     r12, [rbx + CTX_MMAP_BASE]
    mov     r13, [rbx + CTX_MMAP_SIZE]
    mov     rdi, r12
    mov     esi, H3_SIZE
    mov     rdx, FNV_OFFSET
    call    fnv1a64
    mov     rdx, rax
    mov     rdi, [rbx + CTX3_TT_PTR]
    mov     rsi, [rbx + CTX_N_LAYERS]
    imul    rsi, rsi, TT_LAYER_STRIDE
    call    fnv1a64
    mov     r15, rax
    mov     r14, [rbx + CTX3_TT_PTR]
    mov     rbp, [rbx + CTX_N_LAYERS]
    imul    rbp, rbp, TT_N_PER_LAYER
.tt_lp:
    ID_HEAD [r14 + TD_OFFSET]
    add     r14, TT_ENTRY
    dec     rbp
    jnz     .tt_lp
    ID_HEAD [r12 + H3_OFF_TOKEN_EMBD]
    ID_HEAD [r12 + H3_OFF_OUTPUT]
    ID_HEAD [r12 + H3_OFF_OUTPUT_NORM]
    mov     rsi, r13
    mov     eax, 4096
    cmp     rsi, rax
    cmova   rsi, rax
    lea     rdi, [r12 + r13]
    sub     rdi, rsi
    mov     rdx, r15
    call    fnv1a64
    mov     [rbx + CTX3_MODEL_ID], rax
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret
