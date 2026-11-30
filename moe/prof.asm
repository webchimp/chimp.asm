; ============================================================================
; prof.asm — per-stage stopwatch of --profile (prefill spec, P0). prof_mark(stage) adds the
; time since the previous mark to the stage that was running and starts `stage`. Main thread
; only; a no-op unless CTX3_PROF is set, so the generation path pays one compare per mark.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern sys_clock_ns
extern write_cstr
extern write_f64_2dp

section .text

global prof_mark
global prof_reset
global prof_report

; void prof_mark(uint64 stage)
prof_mark:
    lea     rax, [rel g_ctx]
    cmp     qword [rax + CTX3_PROF], 0
    je      .ret
    push    rbx                         ; 8 + 8 (ret) = 16: aligned
    mov     rbx, rdi
    call    sys_clock_ns
    mov     rcx, [rel prof_cur]
    mov     rdx, rax
    sub     rdx, [rel prof_last]
    lea     r8, [rel prof_acc]
    add     [r8 + rcx * 8], rdx
    mov     [rel prof_last], rax
    mov     [rel prof_cur], rbx
    pop     rbx
.ret:
    ret

; void prof_reset(void) — zero the accumulators; the running stage is PROF_IDLE from now
prof_reset:
    sub     rsp, 8
    lea     rdi, [rel prof_acc]
    xor     eax, eax
    mov     ecx, PROF_N
    rep stosq
    mov     qword [rel prof_cur], PROF_IDLE
    call    sys_clock_ns
    mov     [rel prof_last], rax
    add     rsp, 8
    ret

; void prof_report(int fd) — "prof: emb=X row=X ... out=X ms\n" (milliseconds, 2 decimals)
prof_report:
    push    rbx
    push    r12
    push    r13                         ; 3 pushes + ret = 32: aligned
    mov     r12d, edi
    lea     rsi, [rel s_prof]
    call    write_cstr
    xor     ebx, ebx
.lp:
    cmp     ebx, PROF_IDLE
    jae     .end
    mov     edi, r12d
    lea     rax, [rel prof_names]
    mov     rsi, [rax + rbx * 8]
    call    write_cstr
    lea     rax, [rel prof_acc]
    vcvtsi2sd xmm0, xmm0, qword [rax + rbx * 8]
    vdivsd  xmm0, xmm0, [rel d_1e6]
    mov     edi, r12d
    call    write_f64_2dp
    inc     ebx
    jmp     .lp
.end:
    mov     edi, r12d
    lea     rsi, [rel s_prof_end]
    call    write_cstr
    pop     r13
    pop     r12
    pop     rbx
    ret

section .data
align 8
prof_names:   dq s_emb, s_row, s_qkv, s_attn, s_wo, s_router, s_gu, s_down, s_out

section .rodata
align 8
d_1e6:        dq 1.0e6
s_prof:       db "prof:", 0
s_emb:        db " emb=", 0
s_row:        db " row=", 0
s_qkv:        db " qkv=", 0
s_attn:       db " attn=", 0
s_wo:         db " wo=", 0
s_router:     db " router=", 0
s_gu:         db " gu=", 0
s_down:       db " down=", 0
s_out:        db " out=", 0
s_prof_end:   db " ms", 10, 0

section .bss
alignb 8
prof_acc:     resq PROF_N
prof_cur:     resq 1
prof_last:    resq 1
