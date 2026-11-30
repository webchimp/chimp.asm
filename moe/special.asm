; ============================================================================
; special.asm — special tokens in text (--serve: FEED and TOKENIZE), like llama.cpp's
; tokenize with parse_special = true: the bytes of every control or user-defined token
; of the vocabulary become its id, and the text between them goes through tok_encode
; (moe/pretok.asm), so no pre-tokenizer chunk or BPE merge crosses a special token.
; Marked mode (MFEED and MTOKENIZE): a special token's bytes become its id only right
; after a 0x00 byte, which is consumed with it; anywhere else they are ordinary text, and
; so is a 0x00 that no special token follows. The agent marks the structural ones, so a
; file that contains "<|im_end|>" cannot inject a control token.
; The .asmbin has no token types. In Qwen vocabularies the special tokens are the
; added ones, from <|endoftext|> (CTX_EOS_2) to the end: special_init takes every id
; in [min(CTX_EOS_1, CTX_EOS_2), vocab) that has bytes (the [PAD...] ids have none).
; For Qwen3-30B-A3B that is ids 151643-151668, exactly the 20 CONTROL + 6 USER_DEFINED
; tokens of the GGUF. Matching is leftmost, longest first; no special token of Qwen3 is
; a substring of another, so this splits the text as llama.cpp does.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern tok_encode

%define MAX_SPECIAL 256

section .text

global special_init
global special_count
global tok_encode_special

; ----------------------------------------------------------------------------
; void special_init(void) — fills the special-token table from the vocabulary of
; g_ctx (call after model3_init). At most MAX_SPECIAL ids are kept.
; ----------------------------------------------------------------------------
special_init:
    lea     rax, [rel g_ctx]
    mov     rcx, [rax + CTX_EOS_1]
    mov     rdx, [rax + CTX_EOS_2]
    cmp     rdx, rcx
    cmovb   rcx, rdx                    ; first candidate id
    mov     r8, [rax + CTX_TOK_OFFS_PTR]
    mov     r9, [rax + CTX_TOK_BYTES_PTR]
    mov     r10, [rax + CTX_VOCAB_SIZE]
    xor     r11d, r11d                  ; count
    lea     rsi, [rel spec_ids]
    lea     rdi, [rel spec_first]
.lp:
    cmp     rcx, r10
    jae     .done
    mov     eax, [r8 + rcx * 4]
    cmp     eax, [r8 + rcx * 4 + 4]
    je      .next                       ; no bytes: padding
    cmp     r11, MAX_SPECIAL
    jae     .done
    mov     [rsi + r11 * 4], ecx
    inc     r11
    movzx   eax, byte [r9 + rax]        ; first byte
    mov     byte [rdi + rax], 1
.next:
    inc     rcx
    jmp     .lp
.done:
    mov     [rel spec_n], r11
    ret

; uint64 special_count(void) -> number of special tokens found by special_init
special_count:
    mov     rax, [rel spec_n]
    ret

; ----------------------------------------------------------------------------
; match_special (internal): r12 = text, r13 = len, rdi = pos (< len) -> rax = id of
; the longest special token whose bytes start at pos, or -1; rdx = its length.
; Keeps rbx, rbp, r12-r15 and rdi; clobbers rcx, rsi, r8-r11. No calls.
; ----------------------------------------------------------------------------
match_special:
    mov     rax, -1
    xor     edx, edx
    lea     rcx, [rel spec_first]
    movzx   esi, byte [r12 + rdi]
    cmp     byte [rcx + rsi], 0
    je      .quick                      ; no special token starts with this byte
    push    rbx
    push    rbp
    push    r14
    push    r15
    lea     r15, [r12 + rdi]            ; text at pos
    mov     r14, r13
    sub     r14, rdi                    ; bytes left
    lea     rsi, [rel g_ctx]
    mov     r8, [rsi + CTX_TOK_OFFS_PTR]
    mov     r9, [rsi + CTX_TOK_BYTES_PTR]
    xor     r10d, r10d
.lp:
    cmp     r10, [rel spec_n]
    jae     .ret
    lea     rsi, [rel spec_ids]
    mov     r11d, [rsi + r10 * 4]       ; id
    mov     ebx, [r8 + r11 * 4]         ; first byte offset
    mov     ebp, [r8 + r11 * 4 + 4]
    sub     ebp, ebx                    ; length
    cmp     rbp, rdx
    jbe     .next                       ; not longer than the best match
    cmp     rbp, r14
    ja      .next                       ; runs past the end of the text
    add     rbx, r9                     ; its bytes
    xor     ecx, ecx
.cmp:
    movzx   esi, byte [rbx + rcx]
    cmp     sil, [r15 + rcx]
    jne     .next
    inc     rcx
    cmp     rcx, rbp
    jb      .cmp
    mov     rax, r11
    mov     rdx, rbp
.next:
    inc     r10
    jmp     .lp
.ret:
    pop     r15
    pop     r14
    pop     rbp
    pop     rbx
.quick:
    ret

; ----------------------------------------------------------------------------
; encode_range (internal): tok_encode of bytes [rdi, rsi) of r12, appended at
; r14 + rbp * 4 with room r15 - rbp; rbp += tokens written. Called with rsp = 8 mod 16.
; ----------------------------------------------------------------------------
encode_range:
    sub     rsp, 8
    sub     rsi, rdi
    jz      .ret
    add     rdi, r12
    lea     rdx, [r14 + rbp * 4]
    mov     rcx, r15
    sub     rcx, rbp
    call    tok_encode
    add     rbp, rax
.ret:
    add     rsp, 8
    ret

; ----------------------------------------------------------------------------
; uint64 tok_encode_special(const uint8 *text, uint64 len, uint32 *out, uint64 max,
;                           uint64 marked)
; rdi = text, rsi = len, rdx = out, rcx = max, r8 = marked -> rax = tokens written.
; Special tokens (special_init) become their ids; the pieces between them go through
; tok_encode. marked = 0: every occurrence counts. marked = 1: only "\0" + a special
; token counts (the 0x00 is dropped); any other 0x00 is text. max >= 3 * len always
; suffices (tok_encode's rule; a special token takes one slot for its >= 1 bytes).
; Stops early only when out is full.
; ----------------------------------------------------------------------------
tok_encode_special:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 40                     ; 48 + 40 + 8 (ret) = 96: aligned
    mov     r12, rdi                    ; text
    mov     r13, rsi                    ; len
    mov     r14, rdx                    ; out
    mov     r15, rcx                    ; max
    mov     [rsp + 24], r8              ; marked
    xor     ebx, ebx                    ; scan position
    xor     ebp, ebp                    ; tokens written
    mov     qword [rsp], 0              ; start of the current text piece
.scan:
    cmp     rbx, r13
    jae     .last
    cmp     qword [rsp + 24], 0
    jne     .marked
    mov     rdi, rbx
    call    match_special
    test    rax, rax
    jns     .special
    inc     rbx
    jmp     .scan
.marked:
    cmp     byte [r12 + rbx], 0
    jne     .text
    lea     rdi, [rbx + 1]
    cmp     rdi, r13
    jae     .text                       ; a 0x00 at the end: text
    call    match_special
    test    rax, rax
    js      .text
    inc     rdx                         ; the marker goes with the special token
    jmp     .special
.text:
    inc     rbx
    jmp     .scan
.special:
    mov     [rsp + 8], rax              ; id
    mov     [rsp + 16], rdx             ; its bytes
    mov     rdi, [rsp]
    mov     rsi, rbx
    call    encode_range                ; the text before it
    cmp     rbp, r15
    jae     .done                       ; no room for the special token
    mov     eax, [rsp + 8]
    mov     [r14 + rbp * 4], eax
    inc     rbp
    add     rbx, [rsp + 16]
    mov     [rsp], rbx
    jmp     .scan
.last:
    mov     rdi, [rsp]
    mov     rsi, r13
    call    encode_range
.done:
    mov     rax, rbp
    add     rsp, 40
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

section .bss
alignb 8
spec_n:       resq 1
spec_ids:     resd MAX_SPECIAL
spec_first:   resb 256                  ; 1 = some special token starts with this byte
