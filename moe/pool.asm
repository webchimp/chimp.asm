; ============================================================================
; pool.asm — clone() + futex() thread pool for segment jobs (design spec section 7)
; Adapted from shared/threads.asm of llm.asm (alesha-pro, MIT; removed with the old
; engine): same spawn / spin-then-futex wake /
; per-worker 64-byte completion slots, but a worker runs job_run_range on its slice
; of any job instead of a fixed Q8_0 matmul.
;
; Slice of thread tid (0 = the caller of pool_run) among N for a job of T rows:
;   [ceil(tid * T / N), ceil((tid + 1) * T / N))
; Every row is computed by exactly one job_run_range call with the same kernel, so the
; output is bit-identical for any N.
;
; Lifetime: pool_init is called once per process. pool_shutdown only tells the workers
; to exit and does not wait for (join) them, so pool_init after pool_shutdown is not
; supported (a new pool could race with workers of the old one that are still exiting).
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

%define SPIN_LIMIT  200000

extern sys_mmap_anon
extern job_run_range

section .text

global pool_init
global pool_run
global pool_shutdown
global pool_size

; ----------------------------------------------------------------------------
; void pool_init(uint64 n_threads)
; rdi = total threads including the caller, clamped to [1, MAX_THREADS]. Spawns
; n_threads - 1 workers; if a spawn fails the pool keeps the threads it has.
; ----------------------------------------------------------------------------
pool_init:
    push    rbx
    push    r12
    push    r13                         ; 3 pushes + ret = 32: aligned
    cmp     rdi, 1
    jge     .chk_max
    mov     edi, 1
.chk_max:
    cmp     rdi, MAX_THREADS
    jle     .store_n
    mov     edi, MAX_THREADS
.store_n:
    mov     [rel pool_n], rdi
    mov     dword [rel pool_gen], 0
    mov     dword [rel pool_stop], 0
    mov     dword [rel pool_waiters], 0
    lea     rax, [rel pool_done]
    xor     ecx, ecx
.clr_lp:
    mov     dword [rax + rcx], 0
    add     ecx, 64
    cmp     ecx, MAX_THREADS * 64
    jb      .clr_lp

    cmp     rdi, 1
    jle     .done
    mov     r12, rdi
    mov     rbx, 1                      ; worker tid 1 .. n - 1
.spawn_lp:
    cmp     rbx, r12
    jae     .done
    mov     rdi, WORKER_STACK_SIZE
    call    sys_mmap_anon
    test    rax, rax
    js      .spawn_fail
    lea     rsi, [rax + WORKER_STACK_SIZE - 16]
    mov     [rsi], rbx                  ; tid on the worker's own stack
    mov     edi, CLONE_THREAD_FLAGS
    xor     edx, edx
    xor     r10d, r10d
    xor     r8d, r8d
    mov     eax, SYS_clone
    syscall
    test    rax, rax
    jz      .worker_entry
    js      .spawn_fail
    inc     rbx
    jmp     .spawn_lp
.spawn_fail:
    mov     [rel pool_n], rbx
.done:
    pop     r13
    pop     r12
    pop     rbx
    ret

; ---- worker thread (own stack; never returns) ----
.worker_entry:
    pop     r12                         ; tid
    and     rsp, -16
    xor     r13d, r13d                  ; last generation seen
.wait:
    mov     ecx, SPIN_LIMIT
.spin:
    mov     eax, [rel pool_gen]
    cmp     eax, r13d
    jne     .got_job
    pause
    dec     ecx
    jnz     .spin
    lock inc dword [rel pool_waiters]
    mov     eax, [rel pool_gen]
    cmp     eax, r13d
    jne     .unwait
    lea     rdi, [rel pool_gen]
    mov     esi, FUTEX_WAIT_PRIVATE
    mov     edx, r13d
    xor     r10d, r10d
    xor     r8d, r8d
    xor     r9d, r9d
    mov     eax, SYS_futex
    syscall
.unwait:
    lock dec dword [rel pool_waiters]
    jmp     .wait

.got_job:
    cmp     dword [rel pool_stop], 0
    jne     .exit
    mov     r13d, eax
    mov     rbx, [rel pool_job]
    mov     rcx, [rbx + JOB_TOTAL]      ; T
    mov     r8, [rel pool_n]            ; N
    lea     r9, [r8 - 1]
    mov     rax, rcx
    imul    rax, r12
    add     rax, r9
    xor     edx, edx
    div     r8
    mov     r14, rax                    ; g0 = ceil(tid * T / N)
    lea     rax, [r12 + 1]
    imul    rax, rcx
    add     rax, r9
    xor     edx, edx
    div     r8
    mov     r15, rax                    ; g1 = ceil((tid + 1) * T / N)
    cmp     r15, r14
    jbe     .job_done
    mov     rdi, rbx
    mov     rsi, r14
    mov     rdx, r15
    call    job_run_range
.job_done:
    lea     rax, [rel pool_done]
    mov     rcx, r12
    shl     rcx, 6
    mov     [rax + rcx], r13d           ; TSO release: results are visible first
    jmp     .wait
.exit:
    xor     edi, edi
    mov     eax, SYS_exit
    syscall
    hlt

; ----------------------------------------------------------------------------
; void pool_run(const void *job)
; rdi = job. Runs every row of the job across the pool (the caller takes slice 0)
; and returns when all threads are done.
; ----------------------------------------------------------------------------
pool_run:
    mov     rax, [rel pool_n]
    cmp     rax, 1
    jg      .multi
    xor     esi, esi
    mov     rdx, [rdi + JOB_TOTAL]
    jmp     job_run_range
.multi:
    push    rbx
    push    r12
    push    r13                         ; 3 pushes + ret = 32: aligned
    mov     rbx, rax                    ; N
    mov     r13, rdi                    ; job
    mov     [rel pool_job], rdi
    mov     r12d, 1
    lock xadd dword [rel pool_gen], r12d
    inc     r12d                        ; generation of this job
    cmp     dword [rel pool_waiters], 0
    je      .main_slice
    lea     rdi, [rel pool_gen]
    mov     esi, FUTEX_WAKE_PRIVATE
    mov     edx, FUTEX_WAKE_ALL
    xor     r10d, r10d
    xor     r8d, r8d
    xor     r9d, r9d
    mov     eax, SYS_futex
    syscall
.main_slice:
    mov     rax, [r13 + JOB_TOTAL]
    lea     rax, [rax + rbx - 1]
    xor     edx, edx
    div     rbx                         ; g1 of tid 0 = ceil(T / N)
    test    rax, rax
    jz      .wait_workers
    mov     rdi, r13
    xor     esi, esi
    mov     rdx, rax
    call    job_run_range
.wait_workers:
    lea     rdi, [rel pool_done]
    mov     ecx, 1
.wait_tid:
    cmp     rcx, rbx
    jae     .all_done
    mov     rdx, rcx
    shl     rdx, 6
.spin_tid:
    cmp     [rdi + rdx], r12d
    je      .next_tid
    pause
    jmp     .spin_tid
.next_tid:
    inc     rcx
    jmp     .wait_tid
.all_done:
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void pool_shutdown(void) — tells the workers to exit (they call SYS_exit)
; ----------------------------------------------------------------------------
pool_shutdown:
    cmp     qword [rel pool_n], 1
    jle     .ret
    mov     dword [rel pool_stop], 1
    lock inc dword [rel pool_gen]
    lea     rdi, [rel pool_gen]
    mov     esi, FUTEX_WAKE_PRIVATE
    mov     edx, FUTEX_WAKE_ALL
    xor     r10d, r10d
    xor     r8d, r8d
    xor     r9d, r9d
    mov     eax, SYS_futex
    syscall
    mov     qword [rel pool_n], 1
.ret:
    ret

; ----------------------------------------------------------------------------
; uint64 pool_size(void) -> threads the pool runs with (caller included)
; ----------------------------------------------------------------------------
pool_size:
    mov     rax, [rel pool_n]
    ret

section .bss
alignb 64
pool_gen:     resd 1
pool_stop:    resd 1
pool_n:       resq 1
pool_job:     resq 1
alignb 64
pool_waiters: resd 1
resb 60
alignb 64
pool_done:    resb MAX_THREADS * 64     ; one cache line per worker
