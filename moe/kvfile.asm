; ============================================================================
; kvfile.asm — FNV-1a 64, model identity (prefill spec 10.3) and, from Task 5, SAVE / LOAD
; of the KV cache to a validated .kvc file.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern sys_openat_mode
extern sys_pread_all
extern sys_pwrite_all
extern sys_renameat
extern sys_unlinkat
extern sys_getpid
extern sys_close
extern sys_fstat

section .text

global fnv1a64
global model3_identity
global kv_save
global kv_load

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

; ============================================================================
; .kvc files (prefill spec 10.2 and 10.3). Header of KVC_HDR bytes (offsets in
; tools/kvcache.py), ids u32[count] at KVC_HDR, then K as [layer][kv_head][count][head_dim]
; f16 at off_k and V the same at off_v (both aligned to 4096; the gaps are file holes).
; ============================================================================

; kv_layout(uint64 count) -> rax = off_k, rdx = off_v, rcx = bytes of K (= of V), r8 = run
; bytes (count * head_dim * 2). Uses the g_ctx dims; count <= MAX_CTX keeps it in 64 bits.
kv_layout:
    lea     r9, [rel g_ctx]
    mov     r8, [r9 + CTX_HEAD_DIM]
    imul    r8, rdi
    add     r8, r8                      ; run = count * head_dim * 2
    mov     rcx, [r9 + CTX_N_LAYERS]
    imul    rcx, [r9 + CTX_N_KV_HEADS]
    imul    rcx, r8                     ; kv bytes
    lea     rax, [rdi * 4 + 4095]
    and     rax, -4096
    add     rax, KVC_HDR                ; off_k
    lea     rdx, [rcx + 4095]
    and     rdx, -4096
    add     rdx, rax                    ; off_v
    ret

; void kv_tmp_name(const char *path) — kv_tmp = path + ".tmp" + decimal pid (path <= MAX_PATH bytes)
kv_tmp_name:
    push    rbx
    lea     rbx, [rel kv_tmp]
    xor     ecx, ecx
.cp:
    mov     al, [rdi + rcx]
    test    al, al
    jz      .sfx
    mov     [rbx + rcx], al
    inc     rcx
    jmp     .cp
.sfx:
    mov     dword [rbx + rcx], ".tmp"
    lea     rbx, [rbx + rcx + 4]
    call    sys_getpid                  ; rsp: 8 (push) + 8 (ret) = 16: aligned
    lea     rsi, [rbx + 24]             ; digits written backwards from here
    mov     byte [rsi], 0
    mov     r8d, 10
.dig:
    xor     edx, edx
    div     r8
    add     dl, '0'
    dec     rsi
    mov     [rsi], dl
    test    rax, rax
    jnz     .dig
.mv:                                    ; move "<digits>\0" down to rbx
    mov     al, [rsi]
    mov     [rbx], al
    inc     rsi
    inc     rbx
    test    al, al
    jnz     .mv
    pop     rbx
    ret

; int64 kv_runs(int fd, uint8 *cache, uint64 off, uint64 run, uint64 write) -> 0 or -errno.
; For i = layer * n_kv_heads + kv_head: the run of `run` bytes at cache + layer * LSTRIDE +
; kv_head * HSTRIDE is read from (write = 0) or written to (write = 1) file offset off + i * run.
kv_runs:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 24                     ; 48 + 24 + 8 (ret) = 80: aligned
    mov     ebx, edi                    ; fd
    mov     r12, rsi                    ; layer base in the cache
    mov     r13, rdx                    ; file offset
    mov     r14, rcx                    ; run bytes
    mov     [rsp], r8                   ; write?
    lea     rax, [rel g_ctx]
    mov     r15, [rax + CTX_N_LAYERS]
.layer:
    lea     rax, [rel g_ctx]
    mov     rbp, [rax + CTX_N_KV_HEADS]
    mov     [rsp + 8], r12              ; head base
.head:
    mov     edi, ebx
    mov     rsi, [rsp + 8]
    mov     rdx, r14
    mov     rcx, r13
    cmp     qword [rsp], 0
    jne     .write
    call    sys_pread_all
    jmp     .check
.write:
    call    sys_pwrite_all
.check:
    test    rax, rax
    jnz     .ret                        ; -errno
    add     r13, r14
    lea     rax, [rel g_ctx]
    mov     rcx, [rax + CTX3_KV_HEAD_STRIDE]
    add     [rsp + 8], rcx
    dec     rbp
    jnz     .head
    add     r12, [rax + CTX3_KV_LAYER_STRIDE]
    dec     r15
    jnz     .layer
    xor     eax, eax
.ret:
    add     rsp, 24
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; int64 kv_save(const char *path, uint64 count) -> rax = bytes of the file or -errno,
; rdx = FNV-1a 64 of the ids [0, count) (0 on error). 1 <= count <= CTX3_POS (the caller
; checks). Writes path + ".tmp<pid>" (O_CREAT | O_EXCL, mode 0600: never follows or reuses
; an existing file) and renames it over path at the end; on any error the temporary file
; is removed and path is untouched. The cache and CTX3_POS do not change.
; ----------------------------------------------------------------------------
kv_save:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 56                     ; 48 + 56 + 8 (ret) = 112: aligned
    ; [rsp] run, [rsp + 8] off_k, [rsp + 16] off_v, [rsp + 24] file bytes, [rsp + 32] ids hash,
    ; [rsp + 40] saved errno
    lea     rbx, [rel g_ctx]
    mov     r12, rdi                    ; path
    mov     r13, rsi                    ; count
    mov     rdi, [rbx + CTX3_TOKS]
    lea     rsi, [r13 * 4]
    mov     rdx, FNV_OFFSET
    call    fnv1a64
    mov     [rsp + 32], rax
    mov     rdi, r13
    call    kv_layout
    mov     [rsp + 8], rax
    mov     [rsp + 16], rdx
    add     rdx, rcx
    mov     [rsp + 24], rdx
    mov     [rsp], r8
    lea     rdi, [rel kv_hdr]
    xor     eax, eax
    mov     ecx, KVC_HDR / 8
    rep stosq
    lea     rdi, [rel kv_hdr]
    mov     dword [rdi], KVC_MAGIC
    mov     dword [rdi + 4], KVC_VERSION
    mov     rax, [rbx + CTX3_MODEL_ID]
    mov     [rdi + 8], rax
    mov     rax, [rbx + CTX_MMAP_SIZE]
    mov     [rdi + 16], rax
    mov     dword [rdi + 24], KVFMT
    mov     eax, [rbx + CTX_N_LAYERS]
    mov     [rdi + 28], eax
    mov     eax, [rbx + CTX_N_KV_HEADS]
    mov     [rdi + 32], eax
    mov     eax, [rbx + CTX_HEAD_DIM]
    mov     [rdi + 36], eax
    mov     eax, [rbx + CTX_VOCAB_SIZE]
    mov     [rdi + 40], eax
    mov     dword [rdi + 44], 1         ; f16
    mov     [rdi + 48], r13
    mov     rax, [rsp + 32]
    mov     [rdi + 56], rax
    mov     qword [rdi + 64], KVC_HDR
    mov     rax, [rsp + 8]
    mov     [rdi + 72], rax
    mov     rax, [rsp + 16]
    mov     [rdi + 80], rax
    mov     rax, [rsp + 24]
    mov     [rdi + 88], rax
    mov     esi, 96
    mov     rdx, FNV_OFFSET
    call    fnv1a64                     ; rdi = kv_hdr
    lea     rdi, [rel kv_hdr]
    mov     [rdi + 96], rax
    mov     rdi, r12
    call    kv_tmp_name
    lea     rdi, [rel kv_tmp]
    mov     esi, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC
    mov     edx, MODE_0600
    call    sys_openat_mode
    test    rax, rax
    js      .err                        ; nothing was created
    mov     r14, rax                    ; fd
    mov     edi, r14d
    lea     rsi, [rel kv_hdr]
    mov     edx, KVC_HDR
    xor     ecx, ecx
    call    sys_pwrite_all
    test    rax, rax
    jnz     .fail_close
    mov     edi, r14d
    mov     rsi, [rbx + CTX3_TOKS]
    lea     rdx, [r13 * 4]
    mov     ecx, KVC_HDR
    call    sys_pwrite_all
    test    rax, rax
    jnz     .fail_close
    mov     edi, r14d
    mov     rsi, [rbx + CTX_BUF_K_CACHE]
    mov     rdx, [rsp + 8]
    mov     rcx, [rsp]
    mov     r8d, 1
    call    kv_runs
    test    rax, rax
    jnz     .fail_close
    mov     edi, r14d
    mov     rsi, [rbx + CTX_BUF_V_CACHE]
    mov     rdx, [rsp + 16]
    mov     rcx, [rsp]
    mov     r8d, 1
    call    kv_runs
    test    rax, rax
    jnz     .fail_close
    mov     edi, r14d
    call    sys_close
    test    rax, rax
    js      .fail_unlink                ; the fd is closed anyway
    lea     rdi, [rel kv_tmp]
    mov     rsi, r12
    call    sys_renameat
    test    rax, rax
    js      .fail_unlink
    mov     rax, [rsp + 24]
    mov     rdx, [rsp + 32]
    jmp     .ret
.fail_close:
    mov     [rsp + 40], rax
    mov     edi, r14d
    call    sys_close
    jmp     .unlink
.fail_unlink:
    mov     [rsp + 40], rax
.unlink:
    lea     rdi, [rel kv_tmp]
    call    sys_unlinkat
    mov     rax, [rsp + 40]
.err:
    xor     edx, edx
.ret:
    add     rsp, 56
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; int64 kv_load(const char *path) -> rax = count (> 0) and rdx = ids hash; or rax = KVL_FORMAT /
; KVL_MODEL (rdx = 0), KVL_CTX (rdx = count), -errno (rdx = 1 if the cache was already
; touched: CTX3_POS is 0 then, else 0 and the cache is as it was).
; Opened with O_NONBLOCK and checked with fstat before any read: a directory is -EISDIR,
; any other file that is not regular (FIFO, device, socket) is KVL_FORMAT, so LOAD never
; blocks. Validation order (prefill plan, decision 7): size >= KVC_HDR, magic, version,
; header hash, zero padding -> model identity, .asmbin size, KVFMT, dims, vocab, element
; type (KVL_MODEL) -> 1 <= count <= MAX_CTX, offsets, declared and real size (KVL_FORMAT)
; -> count <= ctx (KVL_CTX) -> ids < vocab and their hash (KVL_FORMAT); only then K and V
; are read straight into the cache, the ids into CTX3_TOKS, CTX3_POS = count.
; ----------------------------------------------------------------------------
kv_load:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 48 + STAT_SIZE + 8     ; 48 + 200 + 8 (ret) = 256: aligned
    ; [rsp] run, [rsp + 8] off_k, [rsp + 16] off_v, [rsp + 24] file bytes, [rsp + 32] result,
    ; [rsp + 40] 1 = the cache was touched, [rsp + 48] struct stat
    lea     rbx, [rel g_ctx]
    lea     r12, [rel kv_hdr]
    mov     qword [rsp + 40], 0
    mov     esi, O_RDONLY | O_CLOEXEC | O_NONBLOCK
    xor     edx, edx
    call    sys_openat_mode
    test    rax, rax
    js      .err0
    mov     r14, rax                    ; fd
    mov     edi, r14d
    lea     rsi, [rsp + 48]
    call    sys_fstat
    test    rax, rax
    js      .io
    mov     eax, [rsp + 48 + STAT_ST_MODE]
    and     eax, S_IFMT
    cmp     eax, S_IFREG
    je      .regular
    cmp     eax, S_IFDIR
    jne     .format
    mov     rax, -EISDIR
    jmp     .io
.regular:
    cmp     qword [rsp + 48 + STAT_ST_SIZE], KVC_HDR
    jb      .format
    mov     edi, r14d
    mov     rsi, r12
    mov     edx, KVC_HDR
    xor     ecx, ecx
    call    sys_pread_all
    cmp     rax, -EIO
    je      .format                     ; shorter than the header
    test    rax, rax
    js      .io
    cmp     dword [r12], KVC_MAGIC
    jne     .format
    cmp     dword [r12 + 4], KVC_VERSION
    jne     .format
    mov     rdi, r12
    mov     esi, 96
    mov     rdx, FNV_OFFSET
    call    fnv1a64
    cmp     rax, [r12 + 96]
    jne     .format
    lea     rdi, [r12 + 104]            ; bytes 104 .. KVC_HDR - 1 are zeros
    mov     ecx, (KVC_HDR - 104) / 8
    xor     eax, eax
    repe scasq
    jne     .format
    mov     rax, [r12 + 8]
    cmp     rax, [rbx + CTX3_MODEL_ID]
    jne     .model
    mov     rax, [r12 + 16]
    cmp     rax, [rbx + CTX_MMAP_SIZE]
    jne     .model
    cmp     dword [r12 + 24], KVFMT
    jne     .model
    mov     eax, [r12 + 28]
    cmp     rax, [rbx + CTX_N_LAYERS]
    jne     .model
    mov     eax, [r12 + 32]
    cmp     rax, [rbx + CTX_N_KV_HEADS]
    jne     .model
    mov     eax, [r12 + 36]
    cmp     rax, [rbx + CTX_HEAD_DIM]
    jne     .model
    mov     eax, [r12 + 40]
    cmp     rax, [rbx + CTX_VOCAB_SIZE]
    jne     .model
    cmp     dword [r12 + 44], 1         ; f16
    jne     .model
    mov     r15, [r12 + 48]             ; count
    test    r15, r15
    jz      .format
    cmp     r15, MAX_CTX
    ja      .format
    mov     rdi, r15
    call    kv_layout
    mov     [rsp + 8], rax
    mov     [rsp + 16], rdx
    add     rdx, rcx
    mov     [rsp + 24], rdx
    mov     [rsp], r8
    cmp     qword [r12 + 64], KVC_HDR
    jne     .format
    mov     rax, [rsp + 8]
    cmp     rax, [r12 + 72]
    jne     .format
    mov     rax, [rsp + 16]
    cmp     rax, [r12 + 80]
    jne     .format
    mov     rax, [rsp + 24]
    cmp     rax, [r12 + 88]
    jne     .format
    cmp     rax, [rsp + 48 + STAT_ST_SIZE]
    jne     .format
    cmp     r15, [rbx + CTX_MAX_SEQ]
    ja      .ctx
    mov     edi, r14d
    lea     rsi, [rel kv_ids]
    lea     rdx, [r15 * 4]
    mov     ecx, KVC_HDR
    call    sys_pread_all
    test    rax, rax
    jnz     .io                         ; -EIO here: the file shrank
    lea     rsi, [rel kv_ids]
    mov     rdx, [rbx + CTX_VOCAB_SIZE]
    xor     ecx, ecx
.id:
    mov     eax, [rsi + rcx * 4]
    cmp     rax, rdx
    jae     .format
    inc     rcx
    cmp     rcx, r15
    jb      .id
    lea     rdi, [rel kv_ids]
    lea     rsi, [r15 * 4]
    mov     rdx, FNV_OFFSET
    call    fnv1a64
    cmp     rax, [r12 + 56]
    jne     .format
    mov     qword [rsp + 40], 1         ; from here the cache changes
    mov     edi, r14d
    mov     rsi, [rbx + CTX_BUF_K_CACHE]
    mov     rdx, [rsp + 8]
    mov     rcx, [rsp]
    xor     r8d, r8d
    call    kv_runs
    test    rax, rax
    jnz     .io
    mov     edi, r14d
    mov     rsi, [rbx + CTX_BUF_V_CACHE]
    mov     rdx, [rsp + 16]
    mov     rcx, [rsp]
    xor     r8d, r8d
    call    kv_runs
    test    rax, rax
    jnz     .io
    lea     rsi, [rel kv_ids]
    mov     rdi, [rbx + CTX3_TOKS]
    mov     rcx, r15
    rep movsd
    mov     [rbx + CTX3_POS], r15
    mov     qword [rbx + CTX3_PENDING], -1
    mov     edi, r14d
    call    sys_close
    mov     rax, r15
    mov     rdx, [r12 + 56]
    jmp     .ret
.io:
    mov     [rsp + 32], rax             ; -errno
    cmp     qword [rsp + 40], 0
    je      .io_close
    mov     qword [rbx + CTX3_POS], 0   ; half a cache: empty it
    mov     qword [rbx + CTX3_PENDING], -1
.io_close:
    mov     edi, r14d
    call    sys_close
    mov     rax, [rsp + 32]
    mov     rdx, [rsp + 40]
    jmp     .ret
.ctx:
    mov     edi, r14d
    call    sys_close
    mov     rax, KVL_CTX
    mov     rdx, r15
    jmp     .ret
.format:
    mov     qword [rsp + 32], KVL_FORMAT
    jmp     .close
.model:
    mov     qword [rsp + 32], KVL_MODEL
.close:
    mov     edi, r14d
    call    sys_close
    mov     rax, [rsp + 32]
.err0:
    xor     edx, edx
.ret:
    add     rsp, 48 + STAT_SIZE + 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

section .bss
alignb 64
kv_hdr:       resb KVC_HDR              ; header of the .kvc being written or read
kv_tmp:       resb MAX_PATH + 32        ; path + ".tmp" + pid
alignb 64
kv_ids:       resd MAX_CTX              ; ids of a LOAD, checked before they reach CTX3_TOKS
