; ============================================================================
; pretok.asm — Qwen2 pre-tokenizer + BPE (what llama.cpp does for tokenizer.ggml.pre
; = "qwen2"): the text is split into chunks with the regex
;   (?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}
;   | ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+
; and each chunk goes through tok_encode_bpe (shared/tokenizer.asm) on its own, so no
; merge crosses a chunk boundary. Classes of code points >= 0x80 come from
; unicode_ranges.inc (tools/gen_unicode_ranges.py).
; Invalid UTF-8 is handled as llama.cpp's unicode_cpts_from_utf8 (b12818, checked
; against llama-tokenize): every invalid sequence is exactly one byte (a stray
; continuation byte, F8-FF, or the lead byte of a truncated, overlong or > U+10FFFF
; sequence; surrogates are accepted) and becomes U+FFFD before pre-tokenization and
; BPE. U+FFFD is class "other" (So), like the invalid byte, so the chunks are found
; on the original bytes and only the chunks that contain an invalid sequence are
; copied, with EF BF BD in its place, to a scratch buffer for the BPE.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern tok_encode_bpe

%define C_OTHER 0
%define C_L     1
%define C_N     2
%define C_WS    3                       ; whitespace other than CR / LF
%define C_CRLF  4
%define SAN_CAP (3 * MAX_SERVE_TEXT + 64) ; bytes: the longest chunk tok_encode's callers pass (a --serve payload), all bytes invalid

section .rodata
align 4
%include "unicode_ranges.inc"        ; UCLS_N, ucls_ranges: {u32 first, u32 last, u32 class}

section .text

global tok_encode
global pretok_end

; ----------------------------------------------------------------------------
; cp_decode (internal): r12 = text, r13 = len, rdi = byte position (< len)
; -> eax = code point and edx = its bytes (1..4), or eax = -1 and edx = 1 for an
; invalid sequence (see the header: llama.cpp's rule). Clobbers rcx, rsi, r8; keeps
; rdi and every other register. Uses no stack.
; ----------------------------------------------------------------------------
cp_decode:
    movzx   eax, byte [r12 + rdi]
    mov     edx, 1
    cmp     eax, 0x80
    jb      .ret                        ; ASCII
    cmp     eax, 0xC0
    jb      .invalid                    ; stray continuation byte
    cmp     eax, 0xE0
    jb      .two
    cmp     eax, 0xF0
    jb      .three
    cmp     eax, 0xF8
    jae     .invalid                    ; F8-FF
    mov     edx, 4
    and     eax, 0x07
    mov     r8d, 0x10000                ; smallest value that is not overlong
    jmp     .cont
.two:
    mov     edx, 2
    and     eax, 0x1F
    mov     r8d, 0x80
    jmp     .cont
.three:
    mov     edx, 3
    and     eax, 0x0F
    mov     r8d, 0x800
.cont:
    lea     rcx, [rdi + rdx]
    cmp     rcx, r13
    ja      .invalid                    ; truncated sequence
    mov     esi, 1
.cont_lp:
    lea     rcx, [rdi + rsi]
    movzx   ecx, byte [r12 + rcx]
    xor     ecx, 0x80                   ; continuation bytes 80-BF -> 00-3F
    cmp     ecx, 0x3F
    ja      .invalid
    shl     eax, 6
    or      eax, ecx
    inc     esi
    cmp     esi, edx
    jb      .cont_lp
    cmp     eax, r8d
    jb      .invalid                    ; overlong (C0 / C1 leads, E0 80-9F, F0 80-8F)
    cmp     eax, 0x10FFFF
    ja      .invalid                    ; F4 90-BF, F5-F7
.ret:
    ret
.invalid:
    mov     eax, -1
    mov     edx, 1
    ret

; ----------------------------------------------------------------------------
; cp_class (internal): r12 = text, r13 = len, rdi = byte position (< len)
; -> eax = class (C_*), edx = bytes of the code point (1..4); an invalid sequence
; is one byte of class "other", the class of the U+FFFD that replaces it. Clobbers
; rcx, rsi, r8-r10; keeps rdi and every callee-saved register.
; ----------------------------------------------------------------------------
cp_class:
    movzx   eax, byte [r12 + rdi]
    cmp     eax, 0x80
    jae     .multi
    lea     rcx, [rel ascii_cls]
    movzx   eax, byte [rcx + rax]
    mov     edx, 1
    ret
.multi:
    call    cp_decode                   ; (no stack use: alignment does not matter)
    cmp     eax, -1
    je      .other
    ; binary search: number of ranges with start <= cp
    lea     rsi, [rel ucls_ranges]
    xor     ecx, ecx                    ; lo
    mov     r8d, UCLS_N                 ; hi (exclusive)
.bs_lp:
    cmp     ecx, r8d
    jae     .bs_done
    lea     r9d, [rcx + r8]
    shr     r9d, 1                      ; mid
    imul    r10d, r9d, 12
    cmp     [rsi + r10], eax            ; start(mid) > cp ?
    ja      .bs_left
    lea     ecx, [r9 + 1]               ; lo = mid + 1
    jmp     .bs_lp
.bs_left:
    mov     r8d, r9d                    ; hi = mid
    jmp     .bs_lp
.bs_done:
    test    ecx, ecx
    jz      .other                      ; cp below the first range
    dec     ecx
    imul    ecx, ecx, 12
    cmp     eax, [rsi + rcx + 4]        ; cp <= end ?
    ja      .other
    mov     eax, [rsi + rcx + 8]
    ret
.other:
    mov     eax, C_OTHER
    ret

; ----------------------------------------------------------------------------
; uint64 pretok_end(const uint8 *text, uint64 len, uint64 pos)
; rdi = text, rsi = len, rdx = pos (< len) -> rax = end of the chunk that starts at
; pos (pos < rax <= len), following the alternatives of the regex in order.
; ----------------------------------------------------------------------------
pretok_end:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15
    mov     r12, rdi
    mov     r13, rsi
    mov     r14, rdx

    ; 1. contractions 's 't 'm 'd 're 've 'll (ASCII, any case)
    cmp     byte [r12 + r14], 0x27
    jne     .alt2
    lea     rax, [r14 + 1]
    cmp     rax, r13
    jae     .alt2
    movzx   eax, byte [r12 + r14 + 1]
    or      eax, 0x20                   ; lower case ('S' | 0x20 = 's' only for S/s)
    cmp     eax, 's'
    je      .two_bytes
    cmp     eax, 't'
    je      .two_bytes
    cmp     eax, 'm'
    je      .two_bytes
    cmp     eax, 'd'
    je      .two_bytes
    mov     ecx, 'e'
    cmp     eax, 'r'
    je      .third
    cmp     eax, 'v'
    je      .third
    mov     ecx, 'l'
    cmp     eax, 'l'
    jne     .alt2
.third:
    lea     rax, [r14 + 2]
    cmp     rax, r13
    jae     .alt2
    movzx   eax, byte [r12 + r14 + 2]
    or      eax, 0x20
    cmp     eax, ecx
    jne     .alt2
    lea     rax, [r14 + 3]
    jmp     .ret
.two_bytes:
    lea     rax, [r14 + 2]
    jmp     .ret

    ; 2. [^\r\n\p{L}\p{N}]?\p{L}+
.alt2:
    mov     rdi, r14
    call    cp_class
    mov     r15d, eax                   ; class of the first code point
    mov     ebx, edx                    ; its length
    mov     rdi, r14
    cmp     r15d, C_L
    je      .letters
    cmp     r15d, C_N
    je      .number
    cmp     r15d, C_CRLF
    je      .alt4
    lea     rdi, [r14 + rbx]            ; other / whitespace: is a letter next?
    cmp     rdi, r13
    jae     .alt4
    call    cp_class
    cmp     eax, C_L
    jne     .alt4
    lea     rdi, [r14 + rbx]
.letters:                               ; rdi = first letter
    cmp     rdi, r13
    jae     .ret_rdi
    call    cp_class
    cmp     eax, C_L
    jne     .ret_rdi
    add     rdi, rdx
    jmp     .letters

    ; 3. \p{N}: one code point
.number:
    lea     rax, [r14 + rbx]
    jmp     .ret

    ; 4. " ?[^\s\p{L}\p{N}]+[\r\n]*"
.alt4:
    cmp     byte [r12 + r14], ' '
    jne     .alt4_no_space
    lea     rdi, [r14 + 1]
    cmp     rdi, r13
    jae     .alt4_no_space
    call    cp_class
    cmp     eax, C_OTHER
    jne     .alt4_no_space
    lea     rdi, [r14 + 1]
    jmp     .others
.alt4_no_space:
    cmp     r15d, C_OTHER
    jne     .space
    mov     rdi, r14
.others:                                ; rdi = first "other" code point
    cmp     rdi, r13
    jae     .ret_rdi
    call    cp_class
    cmp     eax, C_OTHER
    jne     .crlf_tail
    add     rdi, rdx
    jmp     .others
.crlf_tail:
    cmp     rdi, r13
    jae     .ret_rdi
    movzx   eax, byte [r12 + rdi]
    cmp     eax, 13
    je      .crlf_next
    cmp     eax, 10
    jne     .ret_rdi
.crlf_next:
    inc     rdi
    jmp     .crlf_tail

    ; 5-7. whitespace run [r14, rdi): \s*[\r\n]+ | \s+(?!\S) | \s+
.space:
    mov     rdi, r14
    xor     r15d, r15d                  ; end of the last CR / LF in the run (0 = none)
    xor     ebx, ebx                    ; code points in the run
    mov     r14, rdi                    ; start of the last code point
.sp_lp:
    cmp     rdi, r13
    jae     .sp_done
    call    cp_class
    cmp     eax, C_WS
    je      .sp_take
    cmp     eax, C_CRLF
    jne     .sp_done
    lea     r15, [rdi + 1]
.sp_take:
    mov     r14, rdi
    add     rdi, rdx
    inc     ebx
    jmp     .sp_lp
.sp_done:
    test    r15, r15
    jz      .no_crlf
    mov     rax, r15                    ; 5: up to the last CR / LF
    jmp     .ret
.no_crlf:
    cmp     rdi, r13
    jae     .ret_rdi                    ; 6: the run ends the text
    cmp     ebx, 2
    jb      .ret_rdi                    ; 7: a single code point before \S
    mov     rax, r14                    ; 6: leave the last one for the next chunk
    jmp     .ret
.ret_rdi:
    mov     rax, rdi
.ret:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; uint64 tok_encode(const uint8 *text, uint64 len, uint32 *out, uint64 max)
; rdi = text, rsi = len, rdx = out, rcx = max -> rax = tokens written. Every chunk
; needs as many slots as bytes, after the U+FFFD replacement, before its merges:
; max >= 3 * len always suffices (MAX_TOK_IDS for MAX_TOK_TEXT bytes). Stops at the
; first chunk that does not fit (in out, or in the SAN_CAP scratch buffer).
; ----------------------------------------------------------------------------
tok_encode:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 24                     ; 48 + 24 + 8 (ret) = 80: aligned
    mov     r12, rdi                    ; text
    mov     r13, rsi                    ; len
    mov     r14, rdx                    ; out
    mov     r15, rcx                    ; max
    xor     ebx, ebx                    ; pos
    xor     ebp, ebp                    ; tokens
.lp:
    cmp     rbx, r13
    jae     .done
    mov     rdi, r12
    mov     rsi, r13
    mov     rdx, rbx
    call    pretok_end
    mov     [rsp], rax                  ; chunk end
    ; bytes after the replacement: + 2 for every invalid sequence (1 byte -> EF BF BD)
    xor     r9d, r9d
    mov     rdi, rbx
.scan:
    cmp     rdi, [rsp]
    jae     .scanned
    call    cp_decode                   ; keeps r9
    cmp     eax, -1
    jne     .scan_next
    add     r9, 2
.scan_next:
    add     rdi, rdx
    jmp     .scan
.scanned:
    mov     rsi, [rsp]
    sub     rsi, rbx
    add     rsi, r9                     ; chunk bytes for the BPE
    lea     rcx, [rbp + rsi]
    cmp     rcx, r15
    ja      .done                       ; no room for this chunk
    lea     rdi, [r12 + rbx]
    test    r9, r9
    jz      .bpe                        ; valid UTF-8: BPE on the text itself
    cmp     rsi, SAN_CAP
    ja      .done
    mov     [rsp + 8], rsi
    lea     r10, [rel san_buf]          ; write pointer
    mov     rdi, rbx
.copy:
    cmp     rdi, [rsp]
    jae     .copied
    call    cp_decode                   ; keeps r9-r11
    cmp     eax, -1
    je      .fffd
    lea     r11, [r12 + rdi]
    xor     ecx, ecx
.copy_cp:
    movzx   eax, byte [r11 + rcx]
    mov     [r10 + rcx], al
    inc     ecx
    cmp     ecx, edx
    jb      .copy_cp
    add     r10, rdx
    add     rdi, rdx
    jmp     .copy
.fffd:
    mov     word [r10], 0xBFEF          ; EF BF BD = U+FFFD
    mov     byte [r10 + 2], 0xBD
    add     r10, 3
    inc     rdi
    jmp     .copy
.copied:
    lea     rdi, [rel san_buf]
    mov     rsi, [rsp + 8]
.bpe:
    lea     rdx, [r14 + rbp * 4]
    mov     rcx, r15
    sub     rcx, rbp
    call    tok_encode_bpe
    add     rbp, rax
    mov     rbx, [rsp]
    jmp     .lp
.done:
    mov     rax, rbp
    add     rsp, 24
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

section .rodata
; class of every ASCII byte: letters 1, digits 2, \t \v \f space 3, \r \n 4, the rest 0
ascii_cls:
    db 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 4, 3, 3, 4, 0, 0      ; 0x00
    times 16 db 0                                         ; 0x10
    db 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0      ; 0x20 ' '
    db 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 0, 0, 0, 0, 0, 0      ; 0x30 '0'-'9'
    db 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1      ; 0x40 'A'-'O'
    db 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0      ; 0x50 'P'-'Z'
    db 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1      ; 0x60 'a'-'o'
    db 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0      ; 0x70 'p'-'z'

section .bss
alignb 64
san_buf:    resb SAN_CAP                ; one chunk with its invalid sequences replaced
