; ============================================================================
; serve.asm — machine mode (--serve): a line protocol on stdin / stdout over the KV
; cache, for programs such as the chimp agent (agent spec, section 3).
; Commands: one ASCII line each, ending in "\n" (a final "\r" is dropped); words are
; separated by one space, with none at the start or the end. FEED, TOKENIZE, MFEED and
; MTOKENIZE are followed by exactly n payload bytes (any bytes, no extra "\n").
;   FEED <n>              -> FED <tokens> <pos> | ERR CTX <need> <free> | ERR INT
;   GEN <max> <temp> <top_p> <seed> <nstop> <id1> ... <idk>
;                         -> TOK <id> <n> + n bytes, one per token, then
;                            END <eos|stop|limit|ctx|int> <tokens> <pos> <ms>
;   TRUNC <pos> -> OK <pos>          RESET -> OK 0
;   TOKENIZE <n> -> TOKS <k> <id1> ... <idk> | ERR INT
;   MFEED <n>, MTOKENIZE <n> -> as FEED and TOKENIZE, but a special token's text is the
;                            token only right after a 0x00 marker, which is dropped
;                            (tok_encode_special, marked mode)
;   INFO -> INFO pos=<p> ctx=<c> vocab=<v> threads=<t> gen=<0|1> batch=<B> kvfmt=<k> model=<id>
;   SAVE <count> <n> + n bytes (path) -> SAVED <count> <bytes> <hash> | ERR IO <errno> | ERR ARG
;   LOAD <n> + n bytes (path)         -> LOADED <count> <hash> | ERR IO <errno> | ERR FORMAT | ERR MODEL
;                                        | ERR CTX <count> <ctx>
;   (paths: 1 to 4096 bytes without 0x00, ERR BIG 4096 above; relative to the engine's cwd. SAVE and LOAD
;   ignore SIGINT. File format and checks: moe/kvfile.asm.)
;   QUIT -> exit 0 (also at the end of stdin)
; Errors, one line: ERR CMD (unknown or malformed line, or longer than LINE_MAX),
; ERR ARG (a value out of range), ERR BIG <max> (payload over MAX_SERVE_TEXT: its bytes
; are read and dropped), ERR STATE (GEN without logits: nothing fed since the start,
; RESET or a TRUNC below the current position).
; Every token GEN emits is in the cache when END is sent (it is forwarded right after
; its TOK event); GEN stops before sampling when the cache is full (END ctx).
; Only events go to stdout. SIGINT sets serve_int (the handler does nothing else):
; GEN checks it before every token (END int) and FEED before every forward pass (ERR
; INT, position restored); it is cleared when a FEED / GEN starts (FEED and TOKENIZE:
; once their payload is read; GEN: once its line is valid), so a SIGINT outside them
; is ignored. The pool workers keep SIGINT blocked (serve_block_sigint before
; pool_init), so the handler always runs on the main thread.
; The BPE merge loop checks serve_int too (tok_int_flag): a SIGINT while FEED or
; TOKENIZE tokenizes its payload answers ERR INT (nothing fed, position unchanged).
; SIGPIPE is ignored: a write to a vanished reader fails and exits with EXIT_OPEN.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern moe_forward
extern sample_logits
extern rng_seed
extern session_feed
extern tok_encode_special
extern tok_int_flag
extern pool_size
extern sys_write_all
extern sys_clock_ns
extern parse_f32
extern fail
extern kv_save
extern kv_load

%define SYS_rt_sigaction    13
%define SYS_rt_sigprocmask  14
%define SYS_rt_sigreturn    15
%define SIGINT              2
%define SIGPIPE             13
%define SIG_BLOCK           0
%define SIG_UNBLOCK         1
%define SIG_IGN             1
%define SA_RESTORER         0x04000000
%define SA_RESTART          0x10000000
%define LINE_MAX            4096        ; bytes of a command line
%define IN_BUF              65536
%define OUT_BUF             65536
%define MAX_STOPS           16          ; stop ids of one GEN

section .text

global serve_block_sigint
global serve_run

; ----------------------------------------------------------------------------
; void serve_block_sigint(void) — blocks SIGINT on the calling thread. Call before
; pool_init: the workers inherit the mask; serve_run unblocks it on the main thread.
; ----------------------------------------------------------------------------
serve_block_sigint:
    mov     edi, SIG_BLOCK
    lea     rsi, [rel sig_set]
    xor     edx, edx
    mov     r10d, 8
    mov     eax, SYS_rt_sigprocmask
    syscall
    ret

; the SIGINT handler (async-signal-safe: one store) and its sa_restorer
sigint_handler:
    mov     byte [rel serve_int], 1
    ret
sigint_restorer:
    mov     eax, SYS_rt_sigreturn
    syscall

; ----------------------------------------------------------------------------
; Output: events are built in out_buf and written to fd 1 by out_flush. A failed
; write (the reader is gone) exits with EXIT_OPEN, like the other modes.
; ----------------------------------------------------------------------------
out_flush:
    sub     rsp, 8
    mov     rdx, [rel out_len]
    test    rdx, rdx
    jz      .ret
    mov     edi, 1
    lea     rsi, [rel out_buf]
    call    sys_write_all
    test    rax, rax
    js      out_fail
    mov     qword [rel out_len], 0
.ret:
    add     rsp, 8
    ret

out_fail:                               ; reached by jmp; fail realigns the stack
    lea     rdi, [rel msg_err_stdout]
    xor     esi, esi
    mov     edx, EXIT_OPEN
    call    fail

; void out_bytes(const void *p, uint64 n): rdi = p, rsi = n
out_bytes:
    push    rbx
    push    r12
    sub     rsp, 8                      ; 16 + 8 + 8 (ret) = 32: aligned
    mov     rbx, rdi
    mov     r12, rsi
    mov     rax, [rel out_len]
    add     rax, r12
    cmp     rax, OUT_BUF
    jbe     .copy
    call    out_flush
    cmp     r12, OUT_BUF
    jbe     .copy
    mov     edi, 1                      ; bigger than the buffer: straight out
    mov     rsi, rbx
    mov     rdx, r12
    call    sys_write_all
    test    rax, rax
    js      out_fail
    jmp     .ret
.copy:
    lea     rdi, [rel out_buf]
    add     rdi, [rel out_len]
    mov     rsi, rbx
    mov     rcx, r12
    rep movsb
    add     [rel out_len], r12
.ret:
    add     rsp, 8
    pop     r12
    pop     rbx
    ret

; void out_str(const char *s): rdi = NUL-terminated string
out_str:
    xor     esi, esi
.lp:
    cmp     byte [rdi + rsi], 0
    je      out_bytes                   ; tail call
    inc     rsi
    jmp     .lp

; void out_u64(uint64 v): rdi = v, in decimal
out_u64:
    sub     rsp, 40                     ; 40 + 8 (ret) = 48: aligned
    mov     rax, rdi
    lea     rsi, [rsp + 32]
    mov     rcx, rsi
    mov     r8d, 10
.lp:
    xor     edx, edx
    div     r8
    add     dl, '0'
    dec     rcx
    mov     [rcx], dl
    test    rax, rax
    jnz     .lp
    mov     rdi, rcx
    sub     rsi, rcx
    call    out_bytes
    add     rsp, 40
    ret

; void out_sp_u64(uint64 v): " " + v
out_sp_u64:
    push    rbx
    mov     rbx, rdi
    lea     rdi, [rel s_sp]
    call    out_str
    mov     rdi, rbx
    call    out_u64
    pop     rbx
    ret

; void reply(const char *s): out_str(s), then out_flush
reply:
    sub     rsp, 8
    call    out_str
    call    out_flush
    add     rsp, 8
    ret

; ----------------------------------------------------------------------------
; Input: stdin through in_buf. SA_RESTART restarts a read() that SIGINT interrupts;
; EINTR is retried anyway.
; ----------------------------------------------------------------------------

; int64 in_byte(void) -> eax = next byte, or -1 at the end of stdin
in_byte:
    mov     rax, [rel in_pos]
    cmp     rax, [rel in_len]
    jb      .have
.refill:
    xor     edi, edi
    lea     rsi, [rel in_buf]
    mov     edx, IN_BUF
    mov     eax, SYS_read
    syscall
    cmp     rax, -4                     ; EINTR
    je      .refill
    test    rax, rax
    jle     .eof
    mov     [rel in_len], rax
    mov     qword [rel in_pos], 0
    xor     eax, eax
.have:
    lea     rcx, [rel in_buf]
    movzx   edx, byte [rcx + rax]
    inc     rax
    mov     [rel in_pos], rax
    mov     eax, edx
    ret
.eof:
    mov     eax, -1
    ret

; int64 read_cmd(void) -> length of the next line in line_buf (NUL-terminated, without
; "\n" and a final "\r"), -1 at the end of stdin, -2 if it had more than LINE_MAX bytes
; or a NUL byte (the whole line is consumed)
read_cmd:
    push    rbx
    push    r12
    sub     rsp, 8                      ; 16 + 8 + 8 (ret) = 32: aligned
    xor     ebx, ebx                    ; length
    xor     r12d, r12d                  ; 1 = rejected
.lp:
    call    in_byte
    cmp     eax, -1
    je      .eof
    cmp     eax, 10
    je      .eol
    test    eax, eax
    jz      .reject
    cmp     rbx, LINE_MAX
    jae     .reject
    lea     rcx, [rel line_buf]
    mov     [rcx + rbx], al
    inc     rbx
    jmp     .lp
.reject:
    mov     r12d, 1
    jmp     .lp
.eol:
    mov     rax, -2
    test    r12d, r12d
    jnz     .ret
    lea     rcx, [rel line_buf]
    test    rbx, rbx
    jz      .term
    cmp     byte [rcx + rbx - 1], 13
    jne     .term
    dec     rbx
.term:
    mov     byte [rcx + rbx], 0
    mov     rax, rbx
    jmp     .ret
.eof:
    mov     rax, -1
.ret:
    add     rsp, 8
    pop     r12
    pop     rbx
    ret

; int64 read_payload(uint64 n, uint8 *dst) -> 0, or -1 if stdin ended first.
; rdi = n, rsi = dst (0: read and drop the bytes)
read_payload:
    push    rbx
    push    r12
    push    r13                         ; 3 pushes + ret = 32: aligned
    mov     rbx, rdi                    ; bytes left
    mov     r12, rsi
.lp:
    test    rbx, rbx
    jz      .ok
    mov     rax, [rel in_pos]
    mov     rcx, [rel in_len]
    sub     rcx, rax                    ; buffered bytes
    jnz     .copy
.refill:
    xor     edi, edi
    lea     rsi, [rel in_buf]
    mov     edx, IN_BUF
    mov     eax, SYS_read
    syscall
    cmp     rax, -4                     ; EINTR
    je      .refill
    test    rax, rax
    jle     .eof
    mov     [rel in_len], rax
    mov     qword [rel in_pos], 0
    jmp     .lp
.copy:
    cmp     rcx, rbx
    jbe     .n_ok
    mov     rcx, rbx
.n_ok:
    sub     rbx, rcx
    mov     r13, rcx
    test    r12, r12
    jz      .skip
    lea     rsi, [rel in_buf]
    add     rsi, rax
    mov     rdi, r12
    rep movsb
    add     r12, r13
.skip:
    add     [rel in_pos], r13
    jmp     .lp
.ok:
    xor     eax, eax
    jmp     .ret
.eof:
    mov     rax, -1
.ret:
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; Line parsing: arg_ptr walks line_buf.
; ----------------------------------------------------------------------------

; next_word() -> rax = start, rdx = length of the next word (0 at the end of the line).
; Words are separated by exactly one space (two spaces give an empty word).
next_word:
    mov     rax, [rel arg_ptr]
    mov     rdx, rax
.lp:
    movzx   ecx, byte [rdx]
    test    ecx, ecx
    jz      .end
    cmp     ecx, ' '
    je      .sp
    inc     rdx
    jmp     .lp
.sp:
    lea     rcx, [rdx + 1]
    mov     [rel arg_ptr], rcx
    sub     rdx, rax
    ret
.end:
    mov     [rel arg_ptr], rdx
    sub     rdx, rax
    ret

; at_end() -> eax = 1 if no words are left
at_end:
    mov     rax, [rel arg_ptr]
    cmp     byte [rax], 0
    sete    al
    movzx   eax, al
    ret

; next_num() -> rax = the next word as a decimal number of 1 to 18 digits, or -1
next_num:
    call    next_word
    test    rdx, rdx
    jz      .bad
    cmp     rdx, 18
    ja      .bad
    mov     rsi, rax
    xor     eax, eax
    xor     ecx, ecx
.lp:
    movzx   r8d, byte [rsi + rcx]
    sub     r8d, '0'
    cmp     r8d, 9
    ja      .bad
    imul    rax, rax, 10
    add     rax, r8
    inc     rcx
    cmp     rcx, rdx
    jb      .lp
    ret
.bad:
    mov     rax, -1
    ret

; next_f32() -> eax = 1 and xmm0 = the next word if it is digits[.digits], else eax = 0
next_f32:
    push    rbx
    call    next_word
    test    rdx, rdx
    jz      .bad
    movzx   ecx, byte [rax]
    sub     ecx, '0'
    cmp     ecx, 9
    ja      .bad
    lea     rbx, [rax + rdx]            ; end of the word
    cmp     byte [rbx - 1], '.'
    je      .bad                        ; "1." : a dot needs digits after it
    mov     rdi, rax
    call    parse_f32                   ; rdi -> first byte it did not take
    cmp     rdi, rbx
    jne     .bad
    mov     eax, 1
    pop     rbx
    ret
.bad:
    xor     eax, eax
    pop     rbx
    ret

; same(rdi = word, rsi = length, rdx = keyword) -> eax = 1 if the word is the keyword
same:
    xor     ecx, ecx
.lp:
    movzx   eax, byte [rdx + rcx]
    cmp     rcx, rsi
    je      .end
    test    eax, eax
    jz      .no
    cmp     al, [rdi + rcx]
    jne     .no
    inc     rcx
    jmp     .lp
.end:
    test    eax, eax
    jnz     .no
    mov     eax, 1
    ret
.no:
    xor     eax, eax
    ret

; ----------------------------------------------------------------------------
; void serve_run(void) — installs the SIGINT handler (and ignores SIGPIPE), prints
; "READY ctx=<N> vocab=<V> threads=<T>" and answers commands until QUIT or the end
; of stdin. Needs session_init, special_init, the arena, the pre-faulted weights
; and the pool (run_serve in main.asm).
; ----------------------------------------------------------------------------
serve_run:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    lea     rbx, [rel g_ctx]
    mov     edi, SIGPIPE
    lea     rsi, [rel sig_ign]
    xor     edx, edx
    mov     r10d, 8
    mov     eax, SYS_rt_sigaction
    syscall
    lea     rax, [rel serve_int]
    mov     [rel tok_int_flag], rax     ; the BPE merge loop stops on SIGINT too
    mov     edi, SIGINT
    lea     rsi, [rel sig_act]
    xor     edx, edx
    mov     r10d, 8
    mov     eax, SYS_rt_sigaction
    syscall
    mov     edi, SIG_UNBLOCK
    lea     rsi, [rel sig_set]
    xor     edx, edx
    mov     r10d, 8
    mov     eax, SYS_rt_sigprocmask
    syscall
    lea     rdi, [rel s_ready]
    call    out_str
    mov     rdi, [rbx + CTX_MAX_SEQ]
    call    out_u64
    lea     rdi, [rel s_vocab]
    call    out_str
    mov     rdi, [rbx + CTX_VOCAB_SIZE]
    call    out_u64
    lea     rdi, [rel s_threads]
    call    out_str
    call    pool_size
    mov     rdi, rax
    call    out_u64
    lea     rdi, [rel s_nl]
    call    reply
.cmd:
    call    read_cmd
    cmp     rax, -1
    je      .quit                       ; end of stdin: the client is gone
    cmp     rax, -2
    je      .bad
    lea     rcx, [rel line_buf]
    test    rax, rax
    jz      .no_tail
    cmp     byte [rcx + rax - 1], ' '
    je      .bad                        ; a space at the end: no word after it
.no_tail:
    mov     [rel arg_ptr], rcx
    call    next_word
    mov     r12, rax
    mov     r13, rdx
    lea     r14, [rel cmd_tab]
.find:
    mov     rdx, [r14]
    test    rdx, rdx
    jz      .bad
    mov     rdi, r12
    mov     rsi, r13
    call    same
    test    eax, eax
    jnz     .run
    add     r14, 24
    jmp     .find
.run:
    mov     rdi, [r14 + 16]
    call    [r14 + 8]                   ; -> 0 next command, 1 quit
    test    rax, rax
    jz      .cmd
.quit:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
    jmp     .cmd

; ----------------------------------------------------------------------------
; Command handlers: the cursor is after the command word; each one writes its
; answer and returns rax = 0 (next command) or 1 (quit).
; ----------------------------------------------------------------------------

cmd_quit:
    sub     rsp, 8
    call    at_end
    test    eax, eax
    jnz     .yes
    lea     rdi, [rel s_err_cmd]
    call    reply
    xor     eax, eax
    add     rsp, 8
    ret
.yes:
    mov     eax, 1
    add     rsp, 8
    ret

cmd_reset:
    sub     rsp, 8
    call    at_end
    test    eax, eax
    jz      .bad
    lea     rax, [rel g_ctx]
    mov     qword [rax + CTX3_POS], 0
    mov     qword [rel logits_ok], 0
    lea     rdi, [rel s_ok0]
    call    reply
    jmp     .ret
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
.ret:
    xor     eax, eax
    add     rsp, 8
    ret

cmd_trunc:
    push    rbx
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     rbx, rax
    call    at_end
    test    eax, eax
    jz      .bad
    lea     rcx, [rel g_ctx]
    cmp     rbx, [rcx + CTX3_POS]
    ja      .arg
    je      .same
    mov     qword [rel logits_ok], 0    ; the logits were for the old last position
.same:
    mov     [rcx + CTX3_POS], rbx
    lea     rdi, [rel s_ok]
    call    out_str
    mov     rdi, rbx
    call    out_u64
    lea     rdi, [rel s_nl]
    call    reply
    jmp     .ret
.arg:
    lea     rdi, [rel s_err_arg]
    call    reply
    jmp     .ret
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
.ret:
    xor     eax, eax
    pop     rbx
    ret

cmd_info:
    push    rbx
    call    at_end
    test    eax, eax
    jz      .bad
    lea     rbx, [rel g_ctx]
    lea     rdi, [rel s_info]
    call    out_str
    mov     rdi, [rbx + CTX3_POS]
    call    out_u64
    lea     rdi, [rel s_i_ctx]
    call    out_str
    mov     rdi, [rbx + CTX_MAX_SEQ]
    call    out_u64
    lea     rdi, [rel s_vocab]
    call    out_str
    mov     rdi, [rbx + CTX_VOCAB_SIZE]
    call    out_u64
    lea     rdi, [rel s_threads]
    call    out_str
    call    pool_size
    mov     rdi, rax
    call    out_u64
    lea     rdi, [rel s_i_gen]
    call    out_str
    mov     rdi, [rel logits_ok]
    call    out_u64
    lea     rdi, [rel s_i_batch]
    call    out_str
    mov     rdi, [rbx + CTX3_BATCH]
    call    out_u64
    lea     rdi, [rel s_i_kvfmt]
    call    out_str
    mov     edi, KVFMT
    call    out_u64
    lea     rdi, [rel s_i_model]
    call    out_str
    mov     rdi, [rbx + CTX3_MODEL_ID]
    call    out_u64                     ; unsigned: out_u64 divides with div
    lea     rdi, [rel s_nl]
    call    reply
    jmp     .ret
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
.ret:
    xor     eax, eax
    pop     rbx
    ret

; FEED <n> (rdi = 1), TOKENIZE <n> (rdi = 0), MFEED <n> (rdi = 3) and MTOKENIZE <n>
; (rdi = 2): bit 0 = feed the ids, bit 1 = marked special tokens
cmd_text:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    lea     rbx, [rel g_ctx]
    mov     r15, rdi
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     r12, rax                    ; payload bytes
    call    at_end
    test    eax, eax
    jz      .bad
    cmp     r12, MAX_SERVE_TEXT
    ja      .big
    mov     rdi, r12
    lea     rsi, [rel payload]
    call    read_payload
    test    rax, rax
    js      .eof
    mov     byte [rel serve_int], 0     ; SIGINT counts from here
    lea     rdi, [rel payload]
    mov     rsi, r12
    lea     rdx, [rel ids]
    mov     ecx, MAX_SERVE_IDS
    mov     r8, r15
    shr     r8, 1                       ; marked
    call    tok_encode_special
    mov     r13, rax                    ; tokens
    cmp     byte [rel serve_int], 0
    jne     .int                        ; SIGINT while tokenizing: the ids are partial
    test    r15, 1
    jz      .toks
    test    r13, r13
    jz      .fed                        ; empty text: nothing to process
    mov     r14, [rbx + CTX_MAX_SEQ]
    sub     r14, [rbx + CTX3_POS]       ; free positions
    cmp     r13, r14
    ja      .no_room
    lea     rdi, [rel ids]
    mov     rsi, r13
    lea     rdx, [rel serve_int]
    call    session_feed
    cmp     rax, -2
    je      .int
    mov     qword [rel logits_ok], 1
.fed:
    lea     rdi, [rel s_fed]
    call    out_str
    mov     rdi, r13
    call    out_u64
    mov     rdi, [rbx + CTX3_POS]
    call    out_sp_u64
    jmp     .nl
.no_room:
    lea     rdi, [rel s_err_ctx]
    call    out_str
    mov     rdi, r13
    call    out_u64
    mov     rdi, r14
    call    out_sp_u64
    jmp     .nl
.int:
    lea     rdi, [rel s_err_int]
    call    reply
    jmp     .ok
.toks:
    lea     rdi, [rel s_toks]
    call    out_str
    mov     rdi, r13
    call    out_u64
    xor     r14d, r14d
.t_lp:
    cmp     r14, r13
    jae     .nl
    lea     rax, [rel ids]
    mov     edi, [rax + r14 * 4]
    call    out_sp_u64
    inc     r14
    jmp     .t_lp
.big:
    mov     rdi, r12
    xor     esi, esi
    call    read_payload                ; read and drop
    test    rax, rax
    js      .eof
    lea     rdi, [rel s_err_big]
    call    out_str
    mov     edi, MAX_SERVE_TEXT
    call    out_u64
    jmp     .nl
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
    jmp     .ok
.nl:
    lea     rdi, [rel s_nl]
    call    reply
.ok:
    xor     eax, eax
    jmp     .ret
.eof:
    mov     eax, 1
.ret:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; GEN <max> <temp> <top_p> <seed> <nstop> <id1> ... <idk>
cmd_gen:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 40                     ; 48 + 40 + 8 (ret) = 96: aligned
    ; [rsp] max, [rsp + 8] seed, [rsp + 16] start ns, [rsp + 24] range error, then
    ; nstop, [rsp + 32] temp (f32), [rsp + 36] top_p (f32)
    lea     rbx, [rel g_ctx]
    mov     qword [rsp + 24], 0
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     [rsp], rax                  ; 0 = no limit
    call    next_f32
    test    eax, eax
    jz      .bad
    vmovss  [rsp + 32], xmm0
    vucomiss xmm0, [rel f_ten]
    jbe     .temp_ok
    mov     qword [rsp + 24], 1         ; temp in [0, 10]
.temp_ok:
    call    next_f32
    test    eax, eax
    jz      .bad
    vmovss  [rsp + 36], xmm0
    vxorps  xmm1, xmm1, xmm1
    vucomiss xmm0, xmm1
    ja      .tp_pos
    mov     qword [rsp + 24], 1         ; top_p in (0, 1]
.tp_pos:
    vucomiss xmm0, [rel f_one]
    jbe     .tp_ok
    mov     qword [rsp + 24], 1
.tp_ok:
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     [rsp + 8], rax              ; 0 = from the clock
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     r12, rax                    ; nstop
    cmp     r12, MAX_STOPS
    ja      .arg
    xor     r13d, r13d
.st_lp:
    cmp     r13, r12
    jae     .st_done
    call    next_num
    cmp     rax, -1
    je      .bad
    cmp     rax, [rbx + CTX_VOCAB_SIZE]
    jb      .st_ok
    mov     qword [rsp + 24], 1         ; stop id outside the vocabulary
.st_ok:
    lea     rcx, [rel stops]
    mov     [rcx + r13 * 4], eax
    inc     r13
    jmp     .st_lp
.st_done:
    call    at_end
    test    eax, eax
    jz      .bad
    cmp     qword [rsp + 24], 0
    jne     .arg
    cmp     qword [rel logits_ok], 0
    je      .state
    mov     [rsp + 24], r12             ; nstop from here on
    mov     eax, [rsp + 32]
    mov     [rbx + CTX3_TEMP], eax
    mov     eax, [rsp + 36]
    mov     [rbx + CTX3_TOP_P], eax
    mov     rsi, [rsp + 8]
    test    rsi, rsi
    jnz     .seed
    call    sys_clock_ns
    mov     rsi, rax
.seed:
    lea     rdi, [rbx + CTX3_RNG]
    call    rng_seed
    mov     byte [rel serve_int], 0     ; SIGINT counts from here
    call    sys_clock_ns
    mov     [rsp + 16], rax
    xor     r14d, r14d                  ; tokens emitted
.lp:
    lea     r15, [rel s_limit]
    mov     rax, [rsp]
    test    rax, rax
    jz      .no_lim
    cmp     r14, rax
    jae     .end
.no_lim:
    lea     r15, [rel s_ctx]
    mov     rax, [rbx + CTX3_POS]
    cmp     rax, [rbx + CTX_MAX_SEQ]
    jae     .end                        ; no room to keep another token
    lea     r15, [rel s_int]
    cmp     byte [rel serve_int], 0
    jne     .end
    mov     rdi, [rbx + CTX_BUF_LOGITS]
    mov     rsi, [rbx + CTX_BUF_PROBS]
    mov     rdx, [rbx + CTX_VOCAB_SIZE]
    vmovss  xmm0, [rbx + CTX3_TEMP]
    vmovss  xmm1, [rbx + CTX3_TOP_P]
    lea     rcx, [rbx + CTX3_RNG]
    call    sample_logits
    mov     rbp, rax                    ; token
    lea     rdi, [rel s_tok]            ; TOK <id> <n>\n + its bytes
    call    out_str
    mov     rdi, rbp
    call    out_u64
    mov     rcx, [rbx + CTX_TOK_OFFS_PTR]
    mov     r12d, [rcx + rbp * 4]
    mov     r13d, [rcx + rbp * 4 + 4]
    sub     r13, r12
    mov     rdi, r13
    call    out_sp_u64
    lea     rdi, [rel s_nl]
    call    out_str
    mov     rdi, [rbx + CTX_TOK_BYTES_PTR]
    add     rdi, r12
    mov     rsi, r13
    call    out_bytes
    call    out_flush
    mov     rdi, rbp                    ; into the cache, logits for the next one
    mov     rsi, [rbx + CTX3_POS]
    mov     edx, 1
    call    moe_forward
    inc     qword [rbx + CTX3_POS]
    inc     r14
    lea     r15, [rel s_eos]
    cmp     rbp, [rbx + CTX_EOS_1]
    je      .end
    cmp     rbp, [rbx + CTX_EOS_2]
    je      .end
    lea     r15, [rel s_stop]
    lea     rdx, [rel stops]
    xor     ecx, ecx
.s_lp:
    cmp     rcx, [rsp + 24]
    jae     .lp
    cmp     ebp, [rdx + rcx * 4]
    je      .end
    inc     rcx
    jmp     .s_lp
.end:
    lea     rdi, [rel s_end]            ; END <reason> <tokens> <pos> <ms>
    call    out_str
    mov     rdi, r15
    call    out_str
    mov     rdi, r14
    call    out_sp_u64
    mov     rdi, [rbx + CTX3_POS]
    call    out_sp_u64
    call    sys_clock_ns
    sub     rax, [rsp + 16]
    xor     edx, edx
    mov     ecx, 1000000
    div     rcx
    mov     rdi, rax
    call    out_sp_u64
    lea     rdi, [rel s_nl]
    call    reply
    jmp     .ok
.arg:
    lea     rdi, [rel s_err_arg]
    call    reply
    jmp     .ok
.state:
    lea     rdi, [rel s_err_state]
    call    reply
    jmp     .ok
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
.ok:
    xor     eax, eax
    add     rsp, 40
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

; int read_path(uint64 n) -> 0: the path is in payload, NUL-terminated; 1: stdin ended; 2: answered
; ERR BIG (bytes dropped); 3: answered ERR ARG (n = 0 or a 0x00 byte in it)
read_path:
    push    rbx                         ; 8 + 8 (ret) = 16: aligned
    mov     rbx, rdi
    cmp     rbx, MAX_PATH
    ja      .big
    mov     rdi, rbx
    lea     rsi, [rel payload]
    call    read_payload
    test    rax, rax
    js      .eof
    test    rbx, rbx
    jz      .arg
    lea     rdi, [rel payload]
    xor     ecx, ecx
.scan:
    cmp     byte [rdi + rcx], 0
    je      .arg
    inc     rcx
    cmp     rcx, rbx
    jb      .scan
    mov     byte [rdi + rbx], 0
    xor     eax, eax
    jmp     .ret
.big:
    mov     rdi, rbx
    xor     esi, esi
    call    read_payload
    test    rax, rax
    js      .eof
    lea     rdi, [rel s_err_big]
    call    out_str
    mov     edi, MAX_PATH
    call    out_u64
    lea     rdi, [rel s_nl]
    call    reply
    mov     eax, 2
    jmp     .ret
.arg:
    lea     rdi, [rel s_err_arg]
    call    reply
    mov     eax, 3
    jmp     .ret
.eof:
    mov     eax, 1
.ret:
    pop     rbx
    ret

; out "ERR IO <rdi>\n"
reply_io:
    push    rbx                         ; aligned
    mov     rbx, rdi
    lea     rdi, [rel s_err_io]
    call    out_str
    mov     rdi, rbx
    call    out_u64
    lea     rdi, [rel s_nl]
    call    reply
    pop     rbx
    ret

; SAVE <count> <n> + n bytes
cmd_save:
    push    rbx
    push    r12
    push    r13                         ; 3 pushes + ret = 32: aligned
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     r12, rax                    ; count
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     r13, rax                    ; path bytes
    call    at_end
    test    eax, eax
    jz      .bad
    mov     rdi, r13
    call    read_path
    cmp     eax, 1
    je      .eof
    test    eax, eax
    jnz     .ok
    lea     rbx, [rel g_ctx]
    test    r12, r12
    jz      .arg
    cmp     r12, [rbx + CTX3_POS]
    ja      .arg
    lea     rdi, [rel payload]
    mov     rsi, r12
    call    kv_save
    test    rax, rax
    js      .io
    mov     rbx, rax                    ; file bytes
    mov     r13, rdx                    ; hash
    lea     rdi, [rel s_saved]
    call    out_str
    mov     rdi, r12
    call    out_u64
    mov     rdi, rbx
    call    out_sp_u64
    mov     rdi, r13
    call    out_sp_u64
    lea     rdi, [rel s_nl]
    call    reply
    jmp     .ok
.io:
    neg     rax
    mov     rdi, rax
    call    reply_io
    jmp     .ok
.arg:
    lea     rdi, [rel s_err_arg]
    call    reply
    jmp     .ok
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
.ok:
    xor     eax, eax
    jmp     .ret
.eof:
    mov     eax, 1
.ret:
    pop     r13
    pop     r12
    pop     rbx
    ret

; LOAD <n> + n bytes
cmd_load:
    push    rbx
    push    r12
    push    r13                         ; aligned
    call    next_num
    cmp     rax, -1
    je      .bad
    mov     r12, rax
    call    at_end
    test    eax, eax
    jz      .bad
    mov     rdi, r12
    call    read_path
    cmp     eax, 1
    je      .eof
    test    eax, eax
    jnz     .ok
    lea     rdi, [rel payload]
    call    kv_load
    mov     r12, rax
    mov     r13, rdx
    test    r12, r12
    jle     .err
    mov     qword [rel logits_ok], 0    ; the file has no logits: FEED before GEN
    lea     rdi, [rel s_loaded]
    call    out_str
    mov     rdi, r12
    call    out_u64
    mov     rdi, r13
    call    out_sp_u64
    lea     rdi, [rel s_nl]
    call    reply
    jmp     .ok
.err:
    cmp     r12, KVL_FORMAT
    je      .format
    cmp     r12, KVL_MODEL
    je      .model
    cmp     r12, KVL_CTX
    je      .ctx
    test    r13, r13                    ; -errno: r13 = 1 if the cache was touched (pos is 0 now)
    jz      .io
    mov     qword [rel logits_ok], 0
.io:
    mov     rdi, r12
    neg     rdi
    call    reply_io
    jmp     .ok
.format:
    lea     rdi, [rel s_err_format]
    call    reply
    jmp     .ok
.model:
    lea     rdi, [rel s_err_model]
    call    reply
    jmp     .ok
.ctx:
    lea     rdi, [rel s_err_ctx]        ; "ERR CTX <count> <ctx>"
    call    out_str
    mov     rdi, r13
    call    out_u64
    lea     rax, [rel g_ctx]
    mov     rdi, [rax + CTX_MAX_SEQ]
    call    out_sp_u64
    lea     rdi, [rel s_nl]
    call    reply
    jmp     .ok
.bad:
    lea     rdi, [rel s_err_cmd]
    call    reply
.ok:
    xor     eax, eax
    jmp     .ret
.eof:
    mov     eax, 1
.ret:
    pop     r13
    pop     r12
    pop     rbx
    ret

section .data
align 8
; struct kernel_sigaction: handler, flags, restorer, mask
sig_act:      dq sigint_handler, SA_RESTORER | SA_RESTART, sigint_restorer, 0
sig_ign:      dq SIG_IGN, 0, 0, 0
; {keyword, handler, rdi for the handler}
cmd_tab:
    dq k_feed,     cmd_text,  1
    dq k_tokenize, cmd_text,  0
    dq k_mfeed,    cmd_text,  3
    dq k_mtokenize, cmd_text, 2
    dq k_gen,      cmd_gen,   0
    dq k_trunc,    cmd_trunc, 0
    dq k_reset,    cmd_reset, 0
    dq k_info,     cmd_info,  0
    dq k_save,     cmd_save,  0
    dq k_load,     cmd_load,  0
    dq k_quit,     cmd_quit,  0
    dq 0, 0, 0
in_pos:       dq 0
in_len:       dq 0
out_len:      dq 0

section .rodata
align 8
sig_set:      dq 1 << (SIGINT - 1)
f_ten:        dd 10.0
f_one:        dd 1.0
k_feed:       db "FEED", 0
k_tokenize:   db "TOKENIZE", 0
k_mfeed:      db "MFEED", 0
k_mtokenize:  db "MTOKENIZE", 0
k_gen:        db "GEN", 0
k_trunc:      db "TRUNC", 0
k_reset:      db "RESET", 0
k_info:       db "INFO", 0
k_save:       db "SAVE", 0
k_load:       db "LOAD", 0
k_quit:       db "QUIT", 0
s_ready:      db "READY ctx=", 0
s_vocab:      db " vocab=", 0
s_threads:    db " threads=", 0
s_info:       db "INFO pos=", 0
s_i_ctx:      db " ctx=", 0
s_i_gen:      db " gen=", 0
s_i_batch:    db " batch=", 0
s_i_kvfmt:    db " kvfmt=", 0
s_i_model:    db " model=", 0
s_fed:        db "FED ", 0
s_toks:       db "TOKS ", 0
s_tok:        db "TOK ", 0
s_end:        db "END ", 0
s_eos:        db "eos", 0
s_stop:       db "stop", 0
s_limit:      db "limit", 0
s_ctx:        db "ctx", 0
s_int:        db "int", 0
s_ok:         db "OK ", 0
s_ok0:        db "OK 0", 10, 0
s_err_cmd:    db "ERR CMD", 10, 0
s_err_arg:    db "ERR ARG", 10, 0
s_err_state:  db "ERR STATE", 10, 0
s_err_int:    db "ERR INT", 10, 0
s_err_ctx:    db "ERR CTX ", 0
s_err_big:    db "ERR BIG ", 0
s_err_io:     db "ERR IO ", 0
s_err_format: db "ERR FORMAT", 10, 0
s_err_model:  db "ERR MODEL", 10, 0
s_saved:      db "SAVED ", 0
s_loaded:     db "LOADED ", 0
s_sp:         db " ", 0
s_nl:         db 10, 0
msg_err_stdout: db "error: no se pudo escribir en la salida estándar", 0

section .bss
alignb 8
serve_int:    resq 1                    ; byte 0: set by the SIGINT handler
logits_ok:    resq 1                    ; 1 = CTX_BUF_LOGITS belongs to position CTX3_POS - 1
arg_ptr:      resq 1
alignb 64
in_buf:       resb IN_BUF
out_buf:      resb OUT_BUF
line_buf:     resb LINE_MAX + 8
stops:        resd MAX_STOPS
alignb 64
payload:      resb MAX_SERVE_TEXT + 8
alignb 64
ids:          resd MAX_SERVE_IDS
