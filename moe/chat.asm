; ============================================================================
; chat.asm — Qwen3 chat template (tokenizer.chat_template of the GGUF). A turn is
;   [close the previous answer: pending token unless it is an EOS, <|im_end|>, "\n"]
;   <|im_start|> "user\n" + message <|im_end|> "\n" <|im_start|> "assistant\n"
;   [thinking off: <think> "\n\n" </think> "\n\n"]
; Special tokens are ids (looked up by their bytes in the vocabulary); every text
; piece between them goes through tok_encode, as llama.cpp does with the rendered
; template. The KV cache keeps the whole conversation, including the <think> blocks
; that the template would drop from earlier turns when re-rendering it.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern str_len
extern tok_encode

section .text

global chat_init
global chat_build

; ----------------------------------------------------------------------------
; int64 chat_init(void) -> 0, or -1 if one of <|im_start|>, <|im_end|>, <think>,
; </think> is not in the vocabulary. Call after model3_init.
; ----------------------------------------------------------------------------
chat_init:
    push    rbx
    sub     rsp, 16                     ; 8 + 16 + 8 (ret) = 32: aligned
    lea     rbx, [rel special_tab]
.lp:
    mov     rdi, [rbx]
    test    rdi, rdi
    jz      .ok
    call    find_token
    test    rax, rax
    js      .ret
    mov     rcx, [rbx + 8]
    mov     [rcx], eax
    add     rbx, 16
    jmp     .lp
.ok:
    xor     eax, eax
.ret:
    add     rsp, 16
    pop     rbx
    ret

; int64 find_token(const char *s) -> highest id whose bytes are exactly s, or -1
find_token:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    mov     r12, rdi
    call    str_len
    mov     r13, rax                    ; length
    lea     rax, [rel g_ctx]
    mov     r14, [rax + CTX_TOK_OFFS_PTR]
    mov     r15, [rax + CTX_TOK_BYTES_PTR]
    mov     rbx, [rax + CTX_VOCAB_SIZE]
.lp:
    dec     rbx
    js      .none
    mov     eax, [r14 + rbx * 4]
    mov     ecx, [r14 + rbx * 4 + 4]
    sub     ecx, eax
    cmp     rcx, r13
    jne     .lp
    lea     rsi, [r15 + rax]
    mov     rdi, r12
    repe cmpsb                          ; rcx = length
    jne     .lp
    mov     rax, rbx
    jmp     .ret
.none:
    mov     rax, -1
.ret:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; uint64 chat_build(const char *text, uint64 len, uint32 *out, uint64 think)
; rdi = user message, rsi = its bytes (<= MAX_TOK_TEXT), rdx = out (room for
; len + TURN_EXTRA tokens), rcx = 0 to append the empty thinking block.
; Reads CTX3_PENDING (closes the previous answer if it is not -1); call chat_init
; first. Returns the number of tokens of the turn.
; ----------------------------------------------------------------------------
chat_build:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    mov     r12, rdi
    mov     r13, rsi
    mov     r14, rdx
    mov     r15, rcx
    xor     ebx, ebx                    ; tokens written
    lea     rax, [rel g_ctx]
    mov     rcx, [rax + CTX3_PENDING]
    cmp     rcx, -1
    je      .user
    cmp     rcx, [rax + CTX_EOS_1]
    je      .close
    cmp     rcx, [rax + CTX_EOS_2]
    je      .close
    mov     [r14 + rbx * 4], ecx        ; last printed token, not yet in the cache
    inc     rbx
.close:
    mov     eax, [rel id_im_end]
    mov     [r14 + rbx * 4], eax
    inc     rbx
    lea     rdi, [rel s_nl]
    mov     esi, 1
    call    .piece
.user:
    mov     eax, [rel id_im_start]
    mov     [r14 + rbx * 4], eax
    inc     rbx
    lea     rdi, [rel text_buf]         ; "user\n" + message, one piece
    lea     rsi, [rel s_user]
    mov     ecx, 5
    rep movsb
    mov     rsi, r12
    mov     rcx, r13
    rep movsb
    lea     rdi, [rel text_buf]
    lea     rsi, [r13 + 5]
    call    .piece
    mov     eax, [rel id_im_end]
    mov     [r14 + rbx * 4], eax
    inc     rbx
    lea     rdi, [rel s_nl]
    mov     esi, 1
    call    .piece
    mov     eax, [rel id_im_start]
    mov     [r14 + rbx * 4], eax
    inc     rbx
    lea     rdi, [rel s_assistant]
    mov     esi, 10
    call    .piece
    test    r15, r15
    jnz     .done
    mov     eax, [rel id_think]
    mov     [r14 + rbx * 4], eax
    inc     rbx
    lea     rdi, [rel s_nl2]
    mov     esi, 2
    call    .piece
    mov     eax, [rel id_think_end]
    mov     [r14 + rbx * 4], eax
    inc     rbx
    lea     rdi, [rel s_nl2]
    mov     esi, 2
    call    .piece
.done:
    mov     rax, rbx
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret
; local: tok_encode(rdi, rsi) appended at out + rbx (stack: 48 + 8 = misaligned by
; 8, so realign around the call)
.piece:
    sub     rsp, 8
    lea     rdx, [r14 + rbx * 4]
    mov     rcx, MAX_TOK_TEXT + TURN_EXTRA
    call    tok_encode
    add     rbx, rax
    add     rsp, 8
    ret

section .data
align 8
special_tab:
    dq s_im_start,  id_im_start
    dq s_im_end,    id_im_end
    dq s_think,     id_think
    dq s_think_end, id_think_end
    dq 0, 0

section .rodata
s_im_start:   db "<|im_start|>", 0
s_im_end:     db "<|im_end|>", 0
s_think:      db "<think>", 0
s_think_end:  db "</think>", 0
s_user:       db "user", 10, 0
s_assistant:  db "assistant", 10, 0
s_nl:         db 10, 0
s_nl2:        db 10, 10, 0

section .bss
alignb 4
id_im_start:  resd 1
id_im_end:    resd 1
id_think:     resd 1
id_think_end: resd 1
alignb 64
text_buf:     resb MAX_TOK_TEXT + 8
