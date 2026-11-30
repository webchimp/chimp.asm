; ============================================================================
; main.asm — llm-asm-moe CLI entry point (_start)
;   -m FILE [--info] [--tokenize TEXT]
;   -m FILE -p TEXT [--raw] [--no-think] [options]   one answer (chat template)
;   -m FILE --chat [--no-think] [options]             multi-turn chat on stdin
;   -m FILE --serve [-t N] [--ctx N]                  machine protocol (moe/serve.asm)
;   -m FILE --bench-pp N [--depth D] [-t N] [--ctx N] [--dump F] [--profile]   prefill benchmark
; Every argument and the prompt are validated before the weights are pre-faulted
; (model3_populate), so a usage error costs no 18.6 GB read.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern model3_init
extern model3_alloc
extern model3_populate
extern pool_init
extern pool_shutdown
extern pool_size
extern dump_open
extern sys_exit_group
extern sys_clock_ns
extern str_len
extern str_eq
extern parse_u64
extern parse_f32
extern write_cstr
extern write_u64
extern write_f64_2dp
extern tok_encode
extern rng_seed
extern session_init
extern session_feed
extern session_generate
extern session_stats
extern chat_init
extern chat_build
extern chat_run
extern mode_sampling
extern special_init
extern serve_block_sigint
extern serve_run
extern model3_identity
extern prof_mark
extern prof_reset
extern prof_report
extern sys_mmap_anon

%define DEFAULT_N_BENCH  256            ; -n of --bench (-p and --chat: no limit)
%define DEFAULT_THREADS  8
%define MAX_NUM_DIGITS   7              ; -n / --ctx / -t / --seed: enough for MAX_CTX (1048576)

%define OPT_BOOL 0
%define OPT_STR  1
%define OPT_NUM  2
%define OPT_F32  3                      ; f32 in the low dword, 1 in the high dword = given

section .text

global _start
global fail

_start:
    mov     r12, [rsp]                  ; argc
    lea     r13, [rsp + 8]              ; argv
    and     rsp, -16

    call    cpu_check
    test    eax, eax
    jnz     .cpu_ok
    mov     edi, 2
    lea     rsi, [rel msg_cpu]
    call    write_cstr
    mov     edi, EXIT_CPU
    call    sys_exit_group
.cpu_ok:

    mov     rbx, 1
.arg_lp:
    cmp     rbx, r12
    jae     .args_done
    mov     r14, [r13 + rbx * 8]
    lea     r15, [rel opt_tab]
.tab_lp:
    mov     rsi, [r15]
    test    rsi, rsi
    jz      .usage                      ; unknown argument
    mov     rdi, r14
    call    str_eq
    test    eax, eax
    jnz     .match
    add     r15, 24
    jmp     .tab_lp
.match:
    mov     rbp, [r15 + 16]             ; destination
    mov     rax, [r15 + 8]              ; kind
    cmp     rax, OPT_BOOL
    jne     .has_value
    mov     qword [rbp], 1
    jmp     .arg_next
.has_value:
    inc     rbx
    cmp     rbx, r12
    jae     .usage                      ; flag without its value
    mov     rdi, [r13 + rbx * 8]
    cmp     rax, OPT_STR
    jne     .not_str
    mov     [rbp], rdi
    jmp     .arg_next
.not_str:
    movzx   ecx, byte [rdi]
    sub     ecx, '0'
    cmp     ecx, 9
    ja      .usage                      ; numbers start with a digit
    cmp     rax, OPT_F32
    jne     .number
    call    parse_f32                   ; leaves rdi at the first unparsed byte
    cmp     byte [rdi], 0
    jne     .usage
    vmovss  [rbp], xmm0
    mov     dword [rbp + 4], 1
    jmp     .arg_next
.number:
    mov     r14, rdi                    ; (flag string no longer needed)
    call    parse_u64                   ; leaves rdi at the first non-digit
    cmp     byte [rdi], 0
    jne     .usage
    mov     rcx, rdi
    sub     rcx, r14                    ; digits
    cmp     rcx, MAX_NUM_DIGITS
    ja      .usage                      ; more than 7 digits: parse_u64 could wrap around
    test    rax, rax
    jz      .usage                      ; -n / --ctx / -t / --seed must be >= 1
    mov     [rbp], rax
.arg_next:
    inc     rbx
    jmp     .arg_lp

.args_done:
    cmp     qword [rel opt_ctx], MAX_CTX
    ja      .usage
    vmovss  xmm0, [rel opt_temp]
    vucomiss xmm0, [rel f_max_temp]
    ja      .usage                      ; --temp in [0, 10]
    cmp     dword [rel opt_top_p + 4], 0
    je      .top_p_ok
    vmovss  xmm0, [rel opt_top_p]
    vxorps  xmm1, xmm1, xmm1
    vucomiss xmm0, xmm1
    jbe     .usage                      ; --top-p in (0, 1]
    vucomiss xmm0, [rel f_one]
    ja      .usage
.top_p_ok:
    cmp     qword [rel opt_model], 0
    je      .usage
    call    check_args                  ; exits with a message on a bad combination
    call    resolve_defaults

    mov     rdi, [rel opt_model]
    call    model3_init                 ; no MAP_POPULATE yet
    test    rax, rax
    jz      .loaded
    mov     rdi, rax
    call    report_load_error           ; does not return
.loaded:
    cmp     qword [rel opt_bench_pp], 0
    je      .no_pp
    call    run_bench_pp
    jmp     .exit_ok
.no_pp:
    cmp     qword [rel opt_serve], 0
    je      .not_serve
    call    run_serve
    jmp     .exit_ok
.not_serve:
    cmp     qword [rel opt_info], 0
    je      .no_info
    call    print_info
.no_info:
    cmp     qword [rel opt_tok_text], 0
    je      .no_tok
    call    print_tokens
.no_tok:
    cmp     qword [rel gen_mode], 0
    je      .exit_ok
    call    run_generation
.exit_ok:
    xor     edi, edi
    call    sys_exit_group

.usage:
    mov     edi, 2
    lea     rsi, [rel msg_usage]
    call    write_cstr
    mov     edi, EXIT_USAGE
    call    sys_exit_group

; ----------------------------------------------------------------------------
; void check_args(void) — combinations of options that make no sense, and the
; prompt / --tokenize text length. Prints the reason and exits with EXIT_USAGE.
; ----------------------------------------------------------------------------
check_args:
    sub     rsp, 8
    cmp     qword [rel opt_serve], 0
    je      .not_serve
    mov     rax, [rel opt_prompt]       ; --serve: only -m, -t and --ctx
    or      rax, [rel opt_chat]
    or      rax, [rel opt_raw]
    or      rax, [rel opt_bench]
    or      rax, [rel opt_dump]
    or      rax, [rel opt_tok_text]
    or      rax, [rel opt_info]
    or      rax, [rel opt_n]
    or      rax, [rel opt_no_think]
    or      rax, [rel opt_seed]
    or      rax, [rel opt_bench_pp]
    or      rax, [rel opt_depth]
    or      rax, [rel opt_profile]
    mov     ecx, [rel opt_temp + 4]
    or      rax, rcx
    mov     ecx, [rel opt_top_p + 4]
    or      rax, rcx
    lea     rdi, [rel msg_e_serve]
    jnz     .fail
    add     rsp, 8
    ret
.not_serve:
    cmp     qword [rel opt_bench_pp], 0
    je      .not_pp
    mov     rax, [rel opt_prompt]       ; --bench-pp: only -t, --ctx, --depth, --dump, --profile
    or      rax, [rel opt_chat]
    or      rax, [rel opt_raw]
    or      rax, [rel opt_bench]
    or      rax, [rel opt_tok_text]
    or      rax, [rel opt_info]
    or      rax, [rel opt_n]
    or      rax, [rel opt_no_think]
    or      rax, [rel opt_seed]
    mov     ecx, [rel opt_temp + 4]
    or      rax, rcx
    mov     ecx, [rel opt_top_p + 4]
    or      rax, rcx
    lea     rdi, [rel msg_e_bench_pp]
    jnz     .fail
    mov     rax, [rel opt_bench_pp]
    add     rax, [rel opt_depth]
    lea     rdi, [rel msg_e_pp_ctx]
    cmp     rax, MAX_CTX
    ja      .fail
    mov     rcx, [rel opt_ctx]
    test    rcx, rcx
    jz      .ok
    cmp     rax, rcx
    ja      .fail
    jmp     .ok
.not_pp:
    mov     rax, [rel opt_depth]
    or      rax, [rel opt_profile]
    lea     rdi, [rel msg_e_depth]
    jnz     .fail
    mov     rax, [rel opt_prompt]
    or      rax, [rel opt_chat]
    mov     [rel gen_mode], rax
    test    rax, rax
    jnz     .gen
    mov     rax, [rel opt_n]            ; options that only matter when generating
    or      rax, [rel opt_ctx]
    or      rax, [rel opt_threads]
    or      rax, [rel opt_dump]
    or      rax, [rel opt_bench]
    or      rax, [rel opt_seed]
    or      rax, [rel opt_raw]
    or      rax, [rel opt_no_think]
    mov     ecx, [rel opt_temp + 4]
    or      rax, rcx
    mov     ecx, [rel opt_top_p + 4]
    or      rax, rcx
    lea     rdi, [rel msg_e_gen_only]
    jnz     .fail
    jmp     .text
.gen:
    cmp     qword [rel opt_chat], 0
    je      .not_chat
    lea     rdi, [rel msg_e_chat_p]
    cmp     qword [rel opt_prompt], 0
    jne     .fail
    lea     rdi, [rel msg_e_bench]
    cmp     qword [rel opt_bench], 0
    jne     .fail
    lea     rdi, [rel msg_e_raw_chat]
    cmp     qword [rel opt_raw], 0
    jne     .fail
.not_chat:
    cmp     qword [rel opt_raw], 0
    je      .text
    lea     rdi, [rel msg_e_raw_think]
    cmp     qword [rel opt_no_think], 0
    jne     .fail
.text:
    mov     rdi, [rel opt_prompt]
    test    rdi, rdi
    jz      .tok_text
    call    str_len
    mov     [rel prompt_len], rax
    lea     rdi, [rel msg_err_empty]
    test    rax, rax
    jz      .fail
    lea     rdi, [rel msg_err_long]
    cmp     rax, MAX_TOK_TEXT
    ja      .fail
.tok_text:
    mov     rdi, [rel opt_tok_text]
    test    rdi, rdi
    jz      .ok
    call    str_len
    lea     rdi, [rel msg_e_tok_long]
    cmp     rax, MAX_TOK_TEXT
    ja      .fail
.ok:
    add     rsp, 8
    ret
.fail:
    xor     esi, esi
    mov     edx, EXIT_USAGE
    call    fail

; ----------------------------------------------------------------------------
; void resolve_defaults(void) — threads (clamped to min(CPUs of the affinity mask,
; MAX_THREADS), with a notice if -t asked for more), tokens per answer, thinking,
; temperature / top-p by mode; rejects --top-p and --seed with a greedy temperature.
; ----------------------------------------------------------------------------
resolve_defaults:
    push    rbx
    push    r12
    push    r13                         ; 3 pushes + ret = 32: aligned
    mov     rbx, [rel opt_threads]
    test    rbx, rbx
    jnz     .thr_given
    mov     ebx, DEFAULT_THREADS
.thr_given:
    call    cpu_count
    mov     r12, rax                    ; CPUs (0 = unknown)
    mov     r13, rax                    ; limit = min(CPUs, MAX_THREADS)
    test    r13, r13
    jz      .lim_max
    cmp     r13, MAX_THREADS
    jbe     .lim_ok
.lim_max:
    mov     r13d, MAX_THREADS
.lim_ok:
    cmp     rbx, r13
    jbe     .thr_ok
    cmp     qword [rel opt_threads], 0
    je      .thr_clamp                  ; the default asked for more: quietly use them all
    mov     edi, 2
    lea     rsi, [rel msg_w_thr]
    call    write_cstr
    mov     edi, 2
    mov     rsi, rbx
    call    write_u64
    cmp     r13, r12
    jne     .w_max                      ; the limit is MAX_THREADS, not the CPUs
    mov     edi, 2
    lea     rsi, [rel msg_w_thr2]
    call    write_cstr
    mov     edi, 2
    mov     rsi, r12
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel msg_w_thr3]
    call    write_cstr
    jmp     .w_used
.w_max:
    mov     edi, 2
    lea     rsi, [rel msg_w_thr_max]
    call    write_cstr
.w_used:
    mov     edi, 2
    mov     rsi, r13
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel msg_w_thr4]
    call    write_cstr
.thr_clamp:
    mov     rbx, r13
.thr_ok:
    mov     [rel n_threads], rbx
    cmp     qword [rel opt_bench_pp], 0
    je      .pp_ctx_ok
    cmp     qword [rel opt_ctx], 0
    jne     .pp_ctx_ok
    mov     rax, [rel opt_bench_pp]     ; --bench-pp without --ctx: N + D positions
    add     rax, [rel opt_depth]
    mov     [rel opt_ctx], rax
.pp_ctx_ok:
    cmp     qword [rel opt_serve], 0
    je      .ctx_ok
    cmp     qword [rel opt_ctx], 0
    jne     .ctx_ok
    mov     qword [rel opt_ctx], SERVE_DEFAULT_CTX
.ctx_ok:

    mov     rax, [rel opt_n]
    test    rax, rax
    jnz     .n_ok
    mov     rax, -1                     ; -p and --chat: no limit (EOS or a full context)
    cmp     qword [rel opt_bench], 0
    je      .n_ok
    mov     eax, DEFAULT_N_BENCH        ; --bench ignores EOS: a fixed length
.n_ok:
    mov     [rel n_gen], rax

    xor     ecx, ecx
    cmp     qword [rel opt_no_think], 0
    sete    cl
    mov     [rel think], rcx

    ; defaults: -p and --chat 0.6 / 0.95, or 0.7 / 0.8 without thinking (Qwen3's
    ; recommendation); --raw greedy (temp 0, top-p 1), for tests and level 2
    lea     rdx, [rel f_greedy]
    cmp     qword [rel opt_raw], 0
    jne     .pick
    lea     rdx, [rel mode_sampling]
    lea     rdx, [rdx + rcx * 8]        ; [think]
.pick:
    cmp     dword [rel opt_temp + 4], 0
    jne     .temp_given
    mov     eax, [rdx]
    mov     [rel opt_temp], eax
.temp_given:
    cmp     dword [rel opt_top_p + 4], 0
    jne     .top_p_given
    mov     eax, [rdx + 4]
    mov     [rel opt_top_p], eax
.top_p_given:
    vmovss  xmm0, [rel opt_temp]
    vxorps  xmm1, xmm1, xmm1
    vucomiss xmm0, xmm1
    ja      .ret
    mov     eax, [rel opt_top_p + 4]
    or      rax, [rel opt_seed]
    jz      .ret
    lea     rdi, [rel msg_e_greedy]
    xor     esi, esi
    mov     edx, EXIT_USAGE
    call    fail
.ret:
    pop     r13
    pop     r12
    pop     rbx
    ret

; uint64 cpu_count(void) -> CPUs in this process's affinity mask (0 if unknown)
cpu_count:
    sub     rsp, 136                    ; 1024-CPU mask; 136 + 8 (ret) = 144: aligned
    xor     edi, edi
    mov     esi, 128
    mov     rdx, rsp
    mov     eax, SYS_sched_getaffinity
    syscall                             ; -> bytes of the kernel mask
    test    rax, rax
    jle     .unknown
    mov     rcx, rax
    xor     eax, eax
    xor     r8d, r8d
.lp:
    popcnt  r9, [rsp + r8]
    add     rax, r9
    add     r8, 8
    cmp     r8, rcx
    jb      .lp
    add     rsp, 136
    ret
.unknown:
    xor     eax, eax
    add     rsp, 136
    ret

; ----------------------------------------------------------------------------
; void run_generation(void) — -p or --chat after model3_init: prompt tokens,
; arena, --dump, pre-fault of the weights, pool and sampler, then the answer or
; the chat loop.
; ----------------------------------------------------------------------------
run_generation:
    push    rbx
    push    r12
    push    r13                         ; 3 pushes + ret = 32: aligned
    lea     rbx, [rel g_ctx]
    call    session_init
    cmp     qword [rel opt_raw], 0
    jne     .tokens
    call    chat_init
    test    rax, rax
    jz      .tokens
    lea     rdi, [rel msg_e_template]
    xor     esi, esi
    mov     edx, EXIT_USAGE
    call    fail
.tokens:
    mov     r12, [rel opt_prompt]
    test    r12, r12
    jz      .alloc
    mov     rdi, r12
    mov     rsi, [rel prompt_len]
    lea     rdx, [rel tok_buf]
    cmp     qword [rel opt_raw], 0
    je      .template
    mov     rcx, MAX_TOK_IDS
    call    tok_encode
    jmp     .have_tokens
.template:
    mov     rcx, [rel think]
    call    chat_build
.have_tokens:
    mov     [rel n_prompt], rax

.alloc:
    mov     rdi, [rel opt_ctx]
    call    model3_alloc
    test    rax, rax
    jz      .alloc_ok
    lea     rdi, [rel msg_err_arena]
    xor     esi, esi
    mov     edx, EXIT_MMAP
    call    fail
.alloc_ok:
    test    r12, r12
    jz      .dump
    mov     rax, [rel n_prompt]
    cmp     rax, [rbx + CTX_MAX_SEQ]
    jbe     .dump
    lea     rdi, [rel msg_err_fit]
    xor     esi, esi
    mov     edx, EXIT_USAGE
    call    fail
.dump:
    mov     rdi, [rel opt_dump]
    test    rdi, rdi
    jz      .populate
    call    dump_open
    test    rax, rax
    jns     .populate
    lea     rdi, [rel msg_err_dump]
    mov     rsi, [rel opt_dump]
    mov     edx, EXIT_OPEN
    call    fail
.populate:
    call    model3_populate             ; the 18.6 GB read happens here
    test    rax, rax
    jz      .populated
    mov     rdi, rax
    call    report_load_error
.populated:
    mov     rdi, [rel n_threads]
    call    pool_init
    mov     eax, [rel opt_temp]
    mov     [rbx + CTX3_TEMP], eax
    mov     eax, [rel opt_top_p]
    mov     [rbx + CTX3_TOP_P], eax
    mov     r13, [rel opt_seed]
    test    r13, r13
    jnz     .seeded
    call    sys_clock_ns                ; no --seed: a different sequence every run,
    xor     edx, edx                    ; in 1..9999999 so that --seed can repeat it
    mov     ecx, 9999999
    div     rcx
    lea     r13, [rdx + 1]
.seeded:
    lea     rdi, [rbx + CTX3_RNG]
    mov     rsi, r13
    call    rng_seed
    vxorps  xmm0, xmm0, xmm0
    vucomiss xmm0, [rbx + CTX3_TEMP]
    jae     .no_seed_msg                ; greedy: the seed is not used
    mov     edi, 2
    lea     rsi, [rel s_seed]
    call    write_cstr
    mov     edi, 2
    mov     rsi, r13
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
.no_seed_msg:

    test    r12, r12
    jz      .chat
    call    run_prompt
    jmp     .done
.chat:
    mov     rdi, [rel think]
    mov     rsi, [rel n_gen]
    mov     rdx, [rel opt_dump]
    mov     ecx, [rel opt_temp + 4]     ; bit 0: --temp given, bit 1: --top-p given
    mov     eax, [rel opt_top_p + 4]
    lea     ecx, [rcx + rax * 2]
    call    chat_run
.done:
    call    pool_shutdown
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void run_serve(void) — --serve after model3_init: special tokens, arena (--ctx,
; SERVE_DEFAULT_CTX by default), pre-fault of the weights, the pool with SIGINT
; blocked in its workers, then the protocol (moe/serve.asm) until QUIT or the end of
; stdin.
; ----------------------------------------------------------------------------
run_serve:
    sub     rsp, 8
    call    session_init
    call    special_init
    mov     rdi, [rel opt_ctx]
    call    model3_alloc
    test    rax, rax
    jz      .alloc_ok
    lea     rdi, [rel msg_err_arena]
    xor     esi, esi
    mov     edx, EXIT_MMAP
    call    fail
.alloc_ok:
    call    model3_populate             ; the 18.6 GB read happens here
    test    rax, rax
    jz      .populated
    mov     rdi, rax
    call    report_load_error
.populated:
    call    model3_identity
    call    serve_block_sigint          ; the workers inherit the blocked SIGINT
    mov     rdi, [rel n_threads]
    call    pool_init
    call    serve_run
    call    pool_shutdown
    add     rsp, 8
    ret

; ----------------------------------------------------------------------------
; void run_bench_pp(void) — --bench-pp N [--depth D]: arena (ctx N + D by default), --dump,
; pre-fault, pool; feeds D pseudo-random ids (not timed), then times the FEED of the next N
; and prints "bench-pp: n=N depth=D batch=B threads=T ms=M tok_s=X.XX" (+ the --profile line).
; ----------------------------------------------------------------------------
run_bench_pp:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    lea     rbx, [rel g_ctx]
    call    session_init
    mov     rdi, [rel opt_ctx]
    call    model3_alloc
    test    rax, rax
    jz      .alloc_ok
    lea     rdi, [rel msg_err_arena]
    xor     esi, esi
    mov     edx, EXIT_MMAP
    call    fail
.alloc_ok:
    mov     rdi, [rel opt_dump]
    test    rdi, rdi
    jz      .ids
    call    dump_open
    test    rax, rax
    jns     .ids
    lea     rdi, [rel msg_err_dump]
    mov     rsi, [rel opt_dump]
    mov     edx, EXIT_OPEN
    call    fail
.ids:
    mov     r12, [rel opt_bench_pp]     ; N
    mov     r13, [rel opt_depth]        ; D
    lea     rdi, [r12 + r13]
    shl     rdi, 2
    call    sys_mmap_anon               ; u32 ids[N + D]
    test    rax, rax
    jns     .ids_ok
    lea     rdi, [rel msg_err_arena]
    xor     esi, esi
    mov     edx, EXIT_MMAP
    call    fail
.ids_ok:
    mov     r14, rax
    mov     rdi, r14
    lea     rsi, [r12 + r13]
    mov     rdx, [rbx + CTX_VOCAB_SIZE]
    call    pp_fill_ids
    call    model3_populate
    test    rax, rax
    jz      .populated
    mov     rdi, rax
    call    report_load_error
.populated:
    mov     rdi, [rel n_threads]
    call    pool_init
    test    r13, r13
    jz      .timed
    mov     rdi, r14
    mov     rsi, r13
    xor     edx, edx
    call    session_feed                ; --depth: not timed
.timed:
    mov     rax, [rel opt_profile]
    mov     [rbx + CTX3_PROF], rax
    call    prof_reset
    call    sys_clock_ns
    mov     r15, rax
    lea     rdi, [r14 + r13 * 4]
    mov     rsi, r12
    xor     edx, edx
    call    session_feed
    call    sys_clock_ns
    sub     rax, r15
    mov     r15, rax                    ; ns of the timed feed
    mov     edi, PROF_IDLE
    call    prof_mark
    mov     edi, 2
    lea     rsi, [rel s_pp_n]
    call    write_cstr
    mov     edi, 2
    mov     rsi, r12
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_pp_d]
    call    write_cstr
    mov     edi, 2
    mov     rsi, r13
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_pp_b]
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rbx + CTX3_BATCH]
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_t]
    call    write_cstr
    call    pool_size
    mov     edi, 2
    mov     rsi, rax
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_ms]
    call    write_cstr
    mov     rax, r15
    xor     edx, edx
    mov     ecx, 1000000
    div     rcx
    mov     edi, 2
    mov     rsi, rax
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_ts]
    call    write_cstr
    vcvtsi2sd xmm0, xmm0, r12
    vmulsd  xmm0, xmm0, [rel d_1e9]
    vcvtsi2sd xmm1, xmm1, r15
    vdivsd  xmm0, xmm0, xmm1
    mov     edi, 2
    call    write_f64_2dp
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
    cmp     qword [rel opt_profile], 0
    je      .done
    mov     edi, 2
    call    prof_report
.done:
    call    pool_shutdown
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; void pp_fill_ids(uint32 *out, uint64 n, uint64 vocab) — the ids of tools/bench_moe.pp_ids
pp_fill_ids:
    mov     rax, PP_SEED
    mov     r8, PP_MULT
    xor     ecx, ecx
.lp:
    cmp     rcx, rsi
    jae     .done
    mov     r9, rax
    shr     r9, 12
    xor     rax, r9
    mov     r9, rax
    shl     r9, 25
    xor     rax, r9
    mov     r9, rax
    shr     r9, 27
    xor     rax, r9
    mov     r9, rax
    imul    r9, r8                      ; r = x * PP_MULT mod 2^64
    shr     r9, 32
    imul    r9, rdx                     ; (r >> 32) * vocab < 2^54
    shr     r9, 32
    mov     [rdi + rcx * 4], r9d
    inc     rcx
    jmp     .lp
.done:
    ret

; ----------------------------------------------------------------------------
; void run_prompt(void) — feeds tok_buf[0, n_prompt), prints the answer until EOS,
; -n tokens (no limit by default) or a full context, then "\n". --bench (256 tokens
; by default): EOS does not stop it, and the
; time of the generation forward passes (prefill excluded) goes to stderr as
; "bench: prompt=P forwards=F threads=T ms=M tok_s=X.XX".
; ----------------------------------------------------------------------------
run_prompt:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    lea     rbx, [rel g_ctx]
    lea     rdi, [rel tok_buf]
    mov     rsi, [rel n_prompt]
    xor     edx, edx                    ; no interrupt flag
    call    session_feed                ; fits: checked against CTX_MAX_SEQ
    mov     rdi, [rel n_gen]
    mov     rsi, [rel opt_bench]
    call    session_generate
    mov     r12, rax                    ; GEN_*
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    cmp     r12, GEN_CTX
    jne     .bench
    mov     edi, 2
    lea     rsi, [rel msg_ctx_full]
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rbx + CTX_MAX_SEQ]
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel msg_ctx_full2]
    call    write_cstr
.bench:
    cmp     qword [rel opt_bench], 0
    je      .ret
    call    session_stats
    mov     r13, rax                    ; forwards
    mov     r14, rdx                    ; ns
    mov     edi, 2
    lea     rsi, [rel s_bench_p]
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rel n_prompt]
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_f]
    call    write_cstr
    mov     edi, 2
    mov     rsi, r13
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_t]
    call    write_cstr
    call    pool_size
    mov     edi, 2
    mov     rsi, rax
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_ms]
    call    write_cstr
    mov     rax, r14
    xor     edx, edx
    mov     ecx, 1000000
    div     rcx
    mov     edi, 2
    mov     rsi, rax
    call    write_u64
    mov     edi, 2
    lea     rsi, [rel s_bench_ts]
    call    write_cstr
    vcvtsi2sd xmm0, xmm0, r13
    vmulsd  xmm0, xmm0, [rel d_1e9]
    vcvtsi2sd xmm1, xmm1, r14
    vdivsd  xmm0, xmm0, xmm1            ; forwards per second
    mov     edi, 2
    call    write_f64_2dp
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
.ret:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; int cpu_check(void) -> eax = 1 if AVX2 + FMA + F16C + POPCNT (+ OS YMM state)
; ----------------------------------------------------------------------------
cpu_check:
    push    rbx
    xor     eax, eax
    cpuid                               ; eax = highest standard leaf
    cmp     eax, 7
    jb      .no
    mov     eax, 1
    cpuid
    mov     r8d, ecx
    and     r8d, (1 << 12) | (1 << 23) | (1 << 27) | (1 << 28) | (1 << 29)   ; FMA, POPCNT, OSXSAVE, AVX, F16C
    cmp     r8d, (1 << 12) | (1 << 23) | (1 << 27) | (1 << 28) | (1 << 29)
    jne     .no
    xor     ecx, ecx
    xgetbv
    and     eax, 6                      ; XMM + YMM state enabled by the OS
    cmp     eax, 6
    jne     .no
    mov     eax, 7
    xor     ecx, ecx
    cpuid
    test    ebx, 1 << 5                 ; AVX2
    jz      .no
    mov     eax, 1
    pop     rbx
    ret
.no:
    xor     eax, eax
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void report_load_error(int64 code) — prints a message and exits; never returns
; (clobbers r12, r14, r15: fine because it does not return)
; ----------------------------------------------------------------------------
report_load_error:
    sub     rsp, 8
    mov     r12, rdi
    lea     r14, [rel msg_err_mmap]
    mov     r15d, EXIT_MMAP
    cmp     r12, ERR_OPEN
    jne     .not_open
    lea     r14, [rel msg_err_open]
    mov     r15d, EXIT_OPEN
.not_open:
    cmp     r12, ERR_HEADER
    jne     .print
    lea     r14, [rel msg_err_hdr]
    mov     r15d, EXIT_HEADER
.print:
    mov     edi, 2
    mov     rsi, r14
    call    write_cstr
    mov     edi, 2
    mov     rsi, [rel opt_model]
    call    write_cstr
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
    mov     edi, r15d
    call    sys_exit_group

; ----------------------------------------------------------------------------
; void fail(const char *msg, const char *arg, int code) — "msg" + arg + "\n" on stderr,
; exit(code). arg may be 0. Never returns. Also used by session.asm and chat.asm.
; ----------------------------------------------------------------------------
fail:
    and     rsp, -16
    mov     rbx, rsi
    mov     r12d, edx
    mov     rsi, rdi
    mov     edi, 2
    call    write_cstr
    test    rbx, rbx
    jz      .nl
    mov     edi, 2
    mov     rsi, rbx
    call    write_cstr
.nl:
    mov     edi, 2
    lea     rsi, [rel s_nl]
    call    write_cstr
    mov     edi, r12d
    call    sys_exit_group

; ----------------------------------------------------------------------------
; void print_info(void) — key=value lines, then one line per layer with tensor types
; ----------------------------------------------------------------------------
print_info:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48 -> aligned

    lea     rbx, [rel info_tab]
.kv_lp:
    mov     rsi, [rbx]
    test    rsi, rsi
    jz      .layers
    mov     edi, 1
    call    write_cstr
    mov     rax, [rbx + 8]
    lea     rcx, [rel g_ctx]
    mov     rsi, [rcx + rax]
    mov     edi, 1
    call    write_u64
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    add     rbx, 16
    jmp     .kv_lp

.layers:
    lea     rax, [rel g_ctx]
    mov     r12, [rax + CTX3_TT_PTR]
    mov     r13, [rax + CTX_N_LAYERS]
    xor     r14d, r14d                  ; layer index
.l_lp:
    cmp     r14, r13
    jae     .done
    mov     edi, 1
    lea     rsi, [rel s_layer]
    call    write_cstr
    mov     edi, 1
    mov     rsi, r14
    call    write_u64
    mov     edi, 1
    lea     rsi, [rel s_types]
    call    write_cstr
    xor     r15d, r15d                  ; tensor slot
.t_lp:
    mov     rax, r15
    shl     rax, 4                      ; * TT_ENTRY
    mov     esi, [r12 + rax + TD_TYPE]
    mov     edi, 1
    call    write_u64
    inc     r15
    cmp     r15, TT_N_PER_LAYER
    jae     .t_done
    mov     edi, 1
    lea     rsi, [rel s_comma]
    call    write_cstr
    jmp     .t_lp
.t_done:
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    add     r12, TT_LAYER_STRIDE
    inc     r14
    jmp     .l_lp
.done:
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void print_tokens(void) — "tokens=" + comma-separated ids of opt_tok_text
; (tok_encode: Qwen2 pre-tokenizer + BPE, no chat template)
; ----------------------------------------------------------------------------
print_tokens:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15

    mov     rbx, [rel opt_tok_text]
    mov     rdi, rbx
    call    str_len
    mov     rsi, rax
    mov     rdi, rbx
    lea     rdx, [rel tok_buf]
    mov     rcx, MAX_TOK_IDS
    call    tok_encode
    mov     r12, rax                    ; n tokens

    mov     edi, 1
    lea     rsi, [rel s_tokens]
    call    write_cstr
    xor     r13d, r13d
    lea     r14, [rel tok_buf]
.lp:
    cmp     r13, r12
    jae     .nl
    test    r13, r13
    jz      .no_comma
    mov     edi, 1
    lea     rsi, [rel s_comma]
    call    write_cstr
.no_comma:
    mov     edi, 1
    mov     esi, [r14 + r13 * 4]
    call    write_u64
    inc     r13
    jmp     .lp
.nl:
    mov     edi, 1
    lea     rsi, [rel s_nl]
    call    write_cstr
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    ret

section .data
align 8
; {flag, kind, destination}
opt_tab:
    dq flg_m,     OPT_STR,  opt_model
    dq flg_info,  OPT_BOOL, opt_info
    dq flg_tok,   OPT_STR,  opt_tok_text
    dq flg_p,     OPT_STR,  opt_prompt
    dq flg_chat,  OPT_BOOL, opt_chat
    dq flg_raw,   OPT_BOOL, opt_raw
    dq flg_nothk, OPT_BOOL, opt_no_think
    dq flg_n,     OPT_NUM,  opt_n
    dq flg_ctx,   OPT_NUM,  opt_ctx
    dq flg_t,     OPT_NUM,  opt_threads
    dq flg_temp,  OPT_F32,  opt_temp
    dq flg_top_p, OPT_F32,  opt_top_p
    dq flg_seed,  OPT_NUM,  opt_seed
    dq flg_dump,  OPT_STR,  opt_dump
    dq flg_bench, OPT_BOOL, opt_bench
    dq flg_serve, OPT_BOOL, opt_serve
    dq flg_bench_pp, OPT_NUM, opt_bench_pp
    dq flg_depth,    OPT_NUM, opt_depth
    dq flg_profile,  OPT_BOOL, opt_profile
    dq 0, 0, 0

info_tab:
    dq s_version,     CTX3_FILE_VER
    dq s_dim,         CTX_DIM
    dq s_n_layers,    CTX_N_LAYERS
    dq s_n_heads,     CTX_N_HEADS
    dq s_n_kv_heads,  CTX_N_KV_HEADS
    dq s_head_dim,    CTX_HEAD_DIM
    dq s_vocab,       CTX_VOCAB_SIZE
    dq s_n_experts,   CTX3_N_EXPERTS
    dq s_n_exp_used,  CTX3_N_EXP_USED
    dq s_expert_ff,   CTX3_EXPERT_FF
    dq s_max_seq,     CTX_MAX_SEQ
    dq s_eos_1,       CTX_EOS_1
    dq s_eos_2,       CTX_EOS_2
    dq s_flags,       CTX3_FLAGS
    dq s_embd_type,   CTX3_EMB_TYPE
    dq s_out_type,    CTX3_OUT_TYPE
    dq s_file_size,   CTX_MMAP_SIZE
    dq 0, 0

section .rodata
flg_m:        db "-m", 0
flg_info:     db "--info", 0
flg_tok:      db "--tokenize", 0
flg_p:        db "-p", 0
flg_chat:     db "--chat", 0
flg_raw:      db "--raw", 0
flg_nothk:    db "--no-think", 0
flg_n:        db "-n", 0
flg_ctx:      db "--ctx", 0
flg_t:        db "-t", 0
flg_temp:     db "--temp", 0
flg_top_p:    db "--top-p", 0
flg_seed:     db "--seed", 0
flg_dump:     db "--dump", 0
flg_bench:    db "--bench", 0
flg_serve:    db "--serve", 0
flg_bench_pp: db "--bench-pp", 0
flg_depth:    db "--depth", 0
flg_profile:  db "--profile", 0
s_version:    db "version=", 0
s_dim:        db "dim=", 0
s_n_layers:   db "n_layers=", 0
s_n_heads:    db "n_heads=", 0
s_n_kv_heads: db "n_kv_heads=", 0
s_head_dim:   db "head_dim=", 0
s_vocab:      db "vocab_size=", 0
s_n_experts:  db "n_experts=", 0
s_n_exp_used: db "n_experts_used=", 0
s_expert_ff:  db "expert_ff=", 0
s_max_seq:    db "max_seq_len=", 0
s_eos_1:      db "eos_1=", 0
s_eos_2:      db "eos_2=", 0
s_flags:      db "flags=", 0
s_embd_type:  db "token_embd_type=", 0
s_out_type:   db "output_type=", 0
s_file_size:  db "file_size=", 0
s_layer:      db "layer=", 0
s_types:      db " types=", 0
s_tokens:     db "tokens=", 0
s_seed:       db "semilla=", 0
s_comma:      db ",", 0
s_nl:         db 10, 0
msg_usage:    db "uso: asm-moe -m MODELO.asmbin [--info] [--tokenize TEXTO]", 10
              db "     asm-moe -m MODELO.asmbin -p TEXTO [--raw] [--no-think] [opciones]", 10
              db "     asm-moe -m MODELO.asmbin --chat [--no-think] [opciones]", 10
              db "     asm-moe -m MODELO.asmbin --serve [-t N] [--ctx N]   (para programas; ver el README)", 10
              db "     asm-moe -m MODELO.asmbin --bench-pp N [--depth D] [-t N] [--ctx N] [--dump F] [--profile]", 10
              db "  -p usa la plantilla de chat de Qwen3 (--raw: el texto tal cual); el pensamiento", 10
              db "  está activado salvo con --no-think. En --chat: /clear, /think, /no_think, /exit.", 10
              db "opciones: -n N (tokens por respuesta; sin -n, hasta el EOS o el fin del contexto;", 10
              db "  --bench: 256)", 10
              db "  --ctx N (contexto; el del modelo)  -t N (hilos; 8)", 10
              db "  --temp X (0 = greedy; 0.6, o 0.7 con --no-think; con --raw: 0)", 10
              db "  --top-p X (0.95, o 0.8 con --no-think)  /think y /no_think cambian a los del", 10
              db "  modo los que no se dieron  --seed N (sin ella, del reloj; se muestra semilla=N)", 10
              db "  --dump ARCHIVO  --bench (solo -p)", 10, 0
msg_cpu:      db "error: este CPU no tiene AVX2 + FMA + F16C + POPCNT", 10, 0
msg_err_open: db "error: no se pudo abrir ", 0
msg_err_hdr:  db "error: no es un .asmbin v3 válido o está truncado: ", 0
msg_err_mmap: db "error: falló mmap (¿falta memoria? revisa .wslconfig): ", 0
msg_err_arena: db "error: no hay memoria para el contexto pedido; prueba con un --ctx menor", 0
msg_err_dump: db "error: no se pudo crear el archivo de --dump: ", 0
msg_err_long: db "error: el prompt es demasiado largo (máximo 65536 bytes)", 0
msg_err_empty: db "error: el prompt está vacío", 0
msg_err_fit:  db "error: el prompt no cabe en el contexto; usa un --ctx mayor", 0
msg_e_tok_long: db "error: el texto de --tokenize es demasiado largo (máximo 65536 bytes)", 0
msg_e_gen_only: db "error: -n, --ctx, -t, --dump, --bench, --temp, --top-p, --seed, --raw y --no-think requieren -p o --chat (-t y --ctx, también --serve y --bench-pp)", 0
msg_e_serve:  db "error: --serve solo se combina con -t y --ctx (lo demás va en los comandos del protocolo)", 0
msg_e_chat_p: db "error: --chat no se combina con -p (en --chat los mensajes llegan por la entrada estándar)", 0
msg_e_bench:  db "error: --bench solo se usa con -p", 0
msg_e_raw_chat: db "error: --raw solo se usa con -p", 0
msg_e_raw_think: db "error: --no-think no tiene efecto con --raw (no hay plantilla de chat)", 0
msg_e_greedy: db "error: --top-p y --seed solo tienen efecto con --temp mayor que 0", 0
msg_e_template: db "error: el vocabulario no tiene los tokens de la plantilla de chat de Qwen3 (<|im_start|>, <|im_end|>, <think>, </think>); con -p usa --raw", 0
msg_w_thr:    db "aviso: -t ", 0
msg_w_thr2:   db " pasa de los ", 0
msg_w_thr3:   db " CPUs disponibles; se usan ", 0
msg_w_thr_max: db " pasa del máximo de 64 hilos; se usan ", 0   ; 64 = MAX_THREADS
msg_w_thr4:   db " hilos", 10, 0
msg_ctx_full: db 10, "aviso: se llenó el contexto (", 0
msg_ctx_full2: db " tokens); se detiene la generación", 10, 0
s_bench_p:    db "bench: prompt=", 0
s_bench_f:    db " forwards=", 0
s_bench_t:    db " threads=", 0
s_bench_ms:   db " ms=", 0
s_bench_ts:   db " tok_s=", 0
s_pp_n:       db "bench-pp: n=", 0
s_pp_d:       db " depth=", 0
s_pp_b:       db " batch=", 0
msg_e_bench_pp: db "error: --bench-pp solo se combina con -t, --ctx, --depth, --dump y --profile", 0
msg_e_pp_ctx: db "error: --bench-pp N + --depth D no cabe en el contexto (--ctx, o 1048576 como máximo)", 0
msg_e_depth:  db "error: --depth y --profile solo se usan con --bench-pp", 0
align 8
d_1e9:        dq 1.0e9
f_one:        dd 1.0
f_max_temp:   dd 10.0
; {temperature, top-p} of --raw (the other modes: mode_sampling in chat.asm)
f_greedy:     dd 0.0, 1.0

section .bss
alignb 8
opt_model:    resq 1
opt_tok_text: resq 1
opt_info:     resq 1
opt_prompt:   resq 1
opt_chat:     resq 1
opt_raw:      resq 1
opt_no_think: resq 1
opt_n:        resq 1
opt_ctx:      resq 1
opt_threads:  resq 1
opt_temp:     resq 1                    ; f32 + given flag (OPT_F32)
opt_top_p:    resq 1
opt_seed:     resq 1
opt_dump:     resq 1
opt_bench:    resq 1
opt_serve:    resq 1
opt_bench_pp: resq 1
opt_depth:    resq 1
opt_profile:  resq 1
gen_mode:     resq 1                    ; -p or --chat
prompt_len:   resq 1
n_threads:    resq 1
n_gen:        resq 1
think:        resq 1
n_prompt:     resq 1
alignb 64
tok_buf:      resd MAX_TOK_IDS
