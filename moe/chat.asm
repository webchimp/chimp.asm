; ============================================================================
; chat.asm — Qwen3 chat template (tokenizer.chat_template of the GGUF) and the
; --chat loop. A turn is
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
extern str_eq
extern write_cstr
extern write_u64
extern tok_encode
extern session_init
extern session_feed
extern session_generate
extern dump_open
extern dump_close
extern fail

%define RD_BUF_SIZE 4096

section .text

global chat_init
global chat_build
global chat_run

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
; MAX_TOK_IDS tokens), rcx = 0 to append the empty thinking block.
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
    mov     ecx, MAX_TOK_IDS
    sub     rcx, rbx                    ; room left in out
    call    tok_encode
    add     rbx, rax
    add     rsp, 8
    ret

; ----------------------------------------------------------------------------
; int64 read_line(char *buf, uint64 cap) — next line of stdin without "\n" (and a
; trailing "\r"), NUL-terminated. -> length, -1 at EOF with nothing read, or -2 if
; the line had more than cap bytes (the whole line is consumed and dropped).
; ----------------------------------------------------------------------------
read_line:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    mov     rbx, rdi
    mov     r12, rsi
    xor     r13d, r13d                  ; bytes kept
    xor     r14d, r14d                  ; 1 = too long
    xor     r15d, r15d                  ; 1 = read anything
.next:
    mov     rax, [rel rd_pos]
    cmp     rax, [rel rd_len]
    jb      .have
.refill:
    xor     edi, edi
    lea     rsi, [rel rd_buf]
    mov     edx, RD_BUF_SIZE
    mov     eax, SYS_read
    syscall
    cmp     rax, -4                     ; EINTR
    je      .refill
    test    rax, rax
    jle     .eof
    mov     [rel rd_len], rax
    mov     qword [rel rd_pos], 0
    xor     eax, eax
.have:
    lea     rcx, [rel rd_buf]
    movzx   ecx, byte [rcx + rax]
    inc     rax
    mov     [rel rd_pos], rax
    mov     r15d, 1
    cmp     ecx, 10
    je      .eol
    cmp     r13, r12
    jae     .overflow
    mov     [rbx + r13], cl
    inc     r13
    jmp     .next
.overflow:
    mov     r14d, 1
    jmp     .next
.eof:
    mov     qword [rel rd_pos], 0
    mov     qword [rel rd_len], 0
    test    r15d, r15d
    jnz     .eol
    mov     rax, -1
    jmp     .ret
.eol:
    mov     rax, -2
    test    r14d, r14d
    jnz     .ret
    test    r13, r13
    jz      .term
    cmp     byte [rbx + r13 - 1], 13
    jne     .term
    dec     r13
.term:
    mov     byte [rbx + r13], 0
    mov     rax, r13
.ret:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void chat_run(uint64 think, uint64 max_tokens, const char *dump_path)
; rdi = 1 for thinking on, rsi = tokens per answer at most, rdx = --dump path or 0.
; Reads one message per line from stdin (terminal or pipe) until EOF or /exit.
; /clear empties the cache (and restarts the --dump file), /think and /no_think
; switch the thinking block of the next turns. "> " and notices go to stderr,
; answers to stdout (one "\n" after each). Needs session_init, chat_init, the
; arena, the pool and the sampler state set up.
; ----------------------------------------------------------------------------
chat_run:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8                      ; 48 + 8 + 8 (ret) = 64: aligned
    mov     r14, rdi                    ; think
    mov     r15, rsi                    ; max tokens per answer
    mov     [rsp], rdx                  ; dump path
    lea     rbx, [rel g_ctx]
    mov     edi, 2
    lea     rsi, [rel msg_banner]
    call    write_cstr
.turn:
    mov     edi, 2
    lea     rsi, [rel s_prompt]
    call    write_cstr
    lea     rdi, [rel line_buf]
    mov     esi, MAX_TOK_TEXT
    call    read_line
    cmp     rax, -1
    je      .quit
    cmp     rax, -2
    jne     .got
    mov     edi, 2
    lea     rsi, [rel msg_line_long]
    call    write_cstr
    jmp     .turn
.got:
    ; trim spaces and tabs at both ends: r12 = start, r13 = length
    lea     r12, [rel line_buf]
    mov     r13, rax
.trim_l:
    test    r13, r13
    jz      .turn                       ; empty line
    movzx   eax, byte [r12]
    cmp     eax, ' '
    je      .trim_l1
    cmp     eax, 9
    jne     .trim_r
.trim_l1:
    inc     r12
    dec     r13
    jmp     .trim_l
.trim_r:
    movzx   eax, byte [r12 + r13 - 1]
    cmp     eax, ' '
    je      .trim_r1
    cmp     eax, 9
    jne     .trimmed
.trim_r1:
    dec     r13
    jmp     .trim_r
.trimmed:
    mov     byte [r12 + r13], 0
    mov     rdi, r12
    lea     rsi, [rel cmd_exit]
    call    str_eq
    test    eax, eax
    jnz     .quit
    mov     rdi, r12
    lea     rsi, [rel cmd_clear]
    call    str_eq
    test    eax, eax
    jnz     .clear
    mov     rdi, r12
    lea     rsi, [rel cmd_think]
    call    str_eq
    test    eax, eax
    jz      .not_think
    mov     r14d, 1
    mov     edi, 2
    lea     rsi, [rel msg_think_on]
    call    write_cstr
    jmp     .turn
.not_think:
    mov     rdi, r12
    lea     rsi, [rel cmd_no_think]
    call    str_eq
    test    eax, eax
    jz      .message
    xor     r14d, r14d
    mov     edi, 2
    lea     rsi, [rel msg_think_off]
    call    write_cstr
    jmp     .turn

.message:
    mov     rdi, r12
    mov     rsi, r13
    lea     rdx, [rel turn_buf]
    mov     rcx, r14
    call    chat_build
    mov     rbp, rax                    ; turn tokens
    mov     rcx, [rbx + CTX_MAX_SEQ]
    sub     rcx, [rbx + CTX3_POS]       ; room
    cmp     rbp, rcx
    ja      .no_room
    lea     rdi, [rel turn_buf]
    mov     rsi, rbp
    call    session_feed
    mov     rdi, r15
    xor     esi, esi
    call    session_generate
    mov     r12, rax                    ; GEN_*
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    cmp     r12, GEN_CTX
    jne     .turn
    mov     edi, 2
    lea     rsi, [rel msg_ctx_full]
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rbx + CTX_MAX_SEQ]
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel msg_ctx_full2]
    call    write_cstr
    jmp     .turn
.no_room:
    mov     edi, 2
    lea     rsi, [rel msg_no_room]
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rbx + CTX3_POS]
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel msg_no_room2]
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rbx + CTX_MAX_SEQ]
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel msg_no_room3]
    call    write_cstr
    jmp     .turn

.clear:
    call    session_init
    mov     rdi, [rsp]
    test    rdi, rdi
    jz      .cleared
    call    dump_close
    mov     rdi, [rsp]
    call    dump_open
    test    rax, rax
    jns     .cleared
    lea     rdi, [rel msg_err_dump]
    mov     rsi, [rsp]
    mov     edx, EXIT_OPEN
    call    fail
.cleared:
    mov     edi, 2
    lea     rsi, [rel msg_cleared]
    call    write_cstr
    jmp     .turn

.quit:
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

section .data
align 8
special_tab:
    dq s_im_start,  id_im_start
    dq s_im_end,    id_im_end
    dq s_think,     id_think
    dq s_think_end, id_think_end
    dq 0, 0
rd_pos:       dq 0
rd_len:       dq 0

section .rodata
s_im_start:   db "<|im_start|>", 0
s_im_end:     db "<|im_end|>", 0
s_think:      db "<think>", 0
s_think_end:  db "</think>", 0
s_user:       db "user", 10, 0
s_assistant:  db "assistant", 10, 0
s_nl:         db 10, 0
s_nl2:        db 10, 10, 0
s_prompt:     db "> ", 0
cmd_exit:     db "/exit", 0
cmd_clear:    db "/clear", 0
cmd_think:    db "/think", 0
cmd_no_think: db "/no_think", 0
msg_banner:   db "asm-moe --chat: escribe un mensaje y presiona Enter. /clear reinicia la conversación,", 10
              db "/think y /no_think activan o desactivan el pensamiento, /exit o Ctrl-D salen.", 10, 0
msg_cleared:  db "(conversación reiniciada)", 10, 0
msg_think_on: db "(pensamiento activado)", 10, 0
msg_think_off: db "(pensamiento desactivado)", 10, 0
msg_line_long: db "aviso: el mensaje pasa de 65536 bytes; se ignora", 10, 0
msg_no_room:  db "aviso: el mensaje no cabe en el contexto (", 0
msg_no_room2: db " de ", 0
msg_no_room3: db " tokens usados); escribe /clear para empezar de nuevo", 10, 0
msg_ctx_full: db "aviso: se llenó el contexto (", 0
msg_ctx_full2: db " tokens); escribe /clear para empezar de nuevo", 10, 0
msg_err_dump: db "error: no se pudo crear el archivo de --dump: ", 0

section .bss
alignb 4
id_im_start:  resd 1
id_im_end:    resd 1
id_think:     resd 1
id_think_end: resd 1
alignb 64
rd_buf:       resb RD_BUF_SIZE
line_buf:     resb MAX_TOK_TEXT + 8
text_buf:     resb MAX_TOK_TEXT + 8
alignb 64
turn_buf:     resd MAX_TOK_IDS
