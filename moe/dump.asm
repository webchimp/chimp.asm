; ============================================================================
; dump.asm — --dump writer for validation level 2 (format: tools/moe_dump.py)
; Everything is a no-op while CTX3_DUMP_FD < 0.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern sys_openat_wr
extern sys_write_all
extern sys_close
extern write_cstr
extern sys_exit_group

section .text

global dump_open
global dump_close
global dump_token_begin
global dump_write

; ----------------------------------------------------------------------------
; int64 dump_open(const char *path) -> fd (also stored in CTX3_DUMP_FD) or -errno
; Creates/truncates the file and writes the 32-byte header. Call after model3_alloc.
; ----------------------------------------------------------------------------
dump_open:
    push    rbx
    sub     rsp, 32                     ; 8 + 32 + 8 (ret) = 48: aligned
    lea     rbx, [rel g_ctx]
    call    sys_openat_wr
    test    rax, rax
    js      .ret
    mov     [rbx + CTX3_DUMP_FD], rax
    mov     dword [rsp], DUMP_MAGIC
    mov     dword [rsp + 4], DUMP_VERSION
    mov     eax, [rbx + CTX_DIM]
    mov     [rsp + 8], eax
    mov     eax, [rbx + CTX_N_LAYERS]
    mov     [rsp + 12], eax
    mov     eax, [rbx + CTX3_N_EXP_USED]
    mov     [rsp + 16], eax
    mov     eax, [rbx + CTX_VOCAB_SIZE]
    mov     [rsp + 20], eax
    mov     eax, [rbx + CTX3_N_EXPERTS]
    mov     [rsp + 24], eax
    mov     dword [rsp + 28], 0
    mov     rdi, rsp
    mov     esi, 32
    call    dump_write
    mov     rax, [rbx + CTX3_DUMP_FD]
.ret:
    add     rsp, 32
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void dump_close(void) — closes the --dump file (if open) and sets CTX3_DUMP_FD = -1.
; /clear in --chat calls it and then dump_open again: the file restarts at pos 0.
; ----------------------------------------------------------------------------
dump_close:
    lea     rax, [rel g_ctx]
    mov     rdi, [rax + CTX3_DUMP_FD]
    test    rdi, rdi
    js      .ret
    mov     qword [rax + CTX3_DUMP_FD], -1
    sub     rsp, 8
    call    sys_close
    add     rsp, 8
.ret:
    ret

; ----------------------------------------------------------------------------
; void dump_token_begin(uint64 token, uint64 pos, uint64 has_logits)
; 16-byte record header: u32 token, u32 pos, u32 has_logits, u32 0
; ----------------------------------------------------------------------------
dump_token_begin:
    sub     rsp, 24                     ; 24 + 8 (ret) = 32: aligned
    mov     [rsp], edi
    mov     [rsp + 4], esi
    mov     [rsp + 8], edx
    mov     dword [rsp + 12], 0
    mov     rdi, rsp
    mov     esi, 16
    call    dump_write
    add     rsp, 24
    ret

; ----------------------------------------------------------------------------
; void dump_write(const void *buf, uint64 bytes)
; A failed write prints an error and exits with EXIT_OPEN.
; ----------------------------------------------------------------------------
dump_write:
    lea     rax, [rel g_ctx]
    mov     rax, [rax + CTX3_DUMP_FD]
    test    rax, rax
    js      .ret
    sub     rsp, 8
    mov     rdx, rsi
    mov     rsi, rdi
    mov     edi, eax
    call    sys_write_all
    add     rsp, 8
    test    rax, rax
    js      .fail
.ret:
    ret
.fail:
    and     rsp, -16
    mov     edi, 2
    lea     rsi, [rel msg_dump_fail]
    call    write_cstr
    mov     edi, EXIT_OPEN
    call    sys_exit_group

section .rodata
msg_dump_fail: db "error: falló la escritura del archivo de --dump", 10, 0
