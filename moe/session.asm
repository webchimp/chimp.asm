; ============================================================================
; session.asm — generation session over the persistent KV cache (-p and --chat).
; CTX3_POS counts the tokens already in the cache; CTX3_PENDING holds the last
; sampled token, which was printed (or was an EOS) but has not been forwarded yet:
; the next chat turn starts by closing that assistant message (moe/chat.asm).
; Every moe_forward call is preceded by a pos < CTX_MAX_SEQ check.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern moe_forward
extern sample_logits
extern tok_write_stdout
extern sys_clock_ns
extern fail

section .text

global session_init
global session_feed
global session_generate
global session_stats

; ----------------------------------------------------------------------------
; void session_init(void) — empty cache: CTX3_POS = 0, CTX3_PENDING = -1. Also
; what /clear does (the old cache entries are simply overwritten).
; ----------------------------------------------------------------------------
session_init:
    lea     rax, [rel g_ctx]
    mov     qword [rax + CTX3_POS], 0
    mov     qword [rax + CTX3_PENDING], -1
    ret

; ----------------------------------------------------------------------------
; int64 session_feed(const uint32 *toks, uint64 n, const uint8 *stop)
; rdi = tokens, rsi = n >= 1, rdx = interrupt flag (0 = none). If CTX3_POS + n >
; CTX_MAX_SEQ returns -1 and feeds nothing. Otherwise runs moe_forward on each token
; at CTX3_POS (logits only for the last one), advances CTX3_POS, sets CTX3_PENDING =
; -1 and returns 0. With a flag, it is checked before every token: if it is not 0,
; CTX3_POS goes back to its value at entry and it returns -2 (the last token was not
; forwarded, so CTX_BUF_LOGITS still holds the logits from before the call).
; ----------------------------------------------------------------------------
session_feed:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8                      ; 48 + 8 + 8 (ret) = 64: aligned
    lea     rbx, [rel g_ctx]
    mov     r12, rdi
    mov     r13, rsi
    mov     rbp, rdx                    ; interrupt flag or 0
    mov     rax, [rbx + CTX3_POS]
    mov     [rsp], rax                  ; position at entry
    add     rax, r13
    cmp     rax, [rbx + CTX_MAX_SEQ]
    ja      .no_room
    xor     r14d, r14d
.lp:
    test    rbp, rbp
    jz      .go
    cmp     byte [rbp], 0
    jne     .interrupted
.go:
    mov     r15, [rbx + CTX3_POS]
    cmp     r15, [rbx + CTX_MAX_SEQ]
    jae     .no_room                    ; unreachable after the check above
    mov     edi, [r12 + r14 * 4]
    mov     rsi, r15
    lea     rax, [r13 - 1]
    xor     edx, edx
    cmp     r14, rax
    sete    dl                          ; logits only for the last token
    call    moe_forward
    inc     qword [rbx + CTX3_POS]
    inc     r14
    cmp     r14, r13
    jb      .lp
    mov     qword [rbx + CTX3_PENDING], -1
    xor     eax, eax
    jmp     .ret
.interrupted:
    mov     rax, [rsp]
    mov     [rbx + CTX3_POS], rax
    mov     rax, -2
    jmp     .ret
.no_room:
    mov     rax, -1
.ret:
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; uint64 session_generate(uint64 max_tokens, uint64 ignore_eos)
; rdi = tokens to print at most (>= 1), rsi = 1 to keep going past EOS (--bench).
; Precondition: CTX_BUF_LOGITS holds the logits of the last forwarded token.
; Loop: sample (CTX3_TEMP / CTX3_TOP_P / CTX3_RNG); an EOS (CTX_EOS_1 / CTX_EOS_2)
; ends it without being printed (GEN_EOS); otherwise print it; after max_tokens
; -> GEN_LIMIT; with CTX3_POS == CTX_MAX_SEQ -> GEN_CTX; else forward it and go on.
; The token that ends the loop is left in CTX3_PENDING, never forwarded.
; Returns rax = GEN_*, rdx = tokens printed. Adds the forward passes and their
; time to the totals of session_stats. A failed write to stdout exits with code 3.
; ----------------------------------------------------------------------------
session_generate:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8                      ; 48 + 8 + 8 (ret) = 64: aligned
    lea     rbx, [rel g_ctx]
    mov     r12, rdi                    ; max tokens
    mov     r13, rsi                    ; ignore EOS
    xor     r14d, r14d                  ; printed
    call    sys_clock_ns
    mov     [rsp], rax
.lp:
    mov     rdi, [rbx + CTX_BUF_LOGITS]
    mov     rsi, [rbx + CTX_BUF_PROBS]
    mov     rdx, [rbx + CTX_VOCAB_SIZE]
    vmovss  xmm0, [rbx + CTX3_TEMP]
    vmovss  xmm1, [rbx + CTX3_TOP_P]
    lea     rcx, [rbx + CTX3_RNG]
    call    sample_logits
    mov     r15, rax                    ; token
    mov     [rbx + CTX3_PENDING], rax
    test    r13, r13
    jnz     .emit
    mov     ebp, GEN_EOS
    cmp     r15, [rbx + CTX_EOS_1]
    je      .done
    cmp     r15, [rbx + CTX_EOS_2]
    je      .done
.emit:
    mov     rdi, r15
    call    tok_write_stdout
    test    rax, rax
    js      .write_err
    inc     r14
    mov     ebp, GEN_LIMIT
    cmp     r14, r12
    jae     .done
    mov     ebp, GEN_CTX
    mov     rsi, [rbx + CTX3_POS]
    cmp     rsi, [rbx + CTX_MAX_SEQ]
    jae     .done
    mov     rdi, r15
    mov     edx, 1
    call    moe_forward
    inc     qword [rbx + CTX3_POS]
    inc     qword [rel st_forwards]
    jmp     .lp
.done:
    call    sys_clock_ns
    sub     rax, [rsp]
    add     [rel st_ns], rax
    mov     eax, ebp
    mov     rdx, r14
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret
.write_err:
    lea     rdi, [rel msg_err_stdout]
    xor     esi, esi
    mov     edx, EXIT_OPEN
    call    fail                        ; does not return

; ----------------------------------------------------------------------------
; session_stats(void) -> rax = generation forward passes so far, rdx = their ns
; (from the first sample to the last forward of every session_generate call)
; ----------------------------------------------------------------------------
session_stats:
    mov     rax, [rel st_forwards]
    mov     rdx, [rel st_ns]
    ret

section .rodata
msg_err_stdout: db "error: no se pudo escribir en la salida estándar", 0

section .bss
alignb 8
st_forwards:  resq 1
st_ns:        resq 1
