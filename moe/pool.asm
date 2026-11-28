; ============================================================================
; pool.asm — runs segment jobs (moe/jobs.asm). M3: a single thread; M4 replaces
; this file with the clone + futex pool, keeping the same three functions.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern job_run_range

section .text

global pool_init
global pool_run
global pool_shutdown

; ----------------------------------------------------------------------------
; void pool_init(uint64 n_threads) — M3 ignores n_threads and uses 1
; ----------------------------------------------------------------------------
pool_init:
    mov     qword [rel pool_n], 1
    ret

; ----------------------------------------------------------------------------
; void pool_run(const void *job) — computes every row of the job, returns when done
; ----------------------------------------------------------------------------
pool_run:
    xor     esi, esi
    mov     rdx, [rdi + JOB_TOTAL]
    jmp     job_run_range

; ----------------------------------------------------------------------------
; void pool_shutdown(void)
; ----------------------------------------------------------------------------
pool_shutdown:
    ret

section .bss
alignb 8
pool_n: resq 1
