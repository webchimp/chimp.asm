; ============================================================================
; sample.asm — next-token choice (design spec section 5, step 4): greedy argmax, or
; temperature + top-p (nucleus) with a seeded xorshift64* generator. It runs on the
; main thread after the forward pass, so the same seed gives the same tokens for any
; number of threads (spec section 10).
; Top-p is exact: the nucleus is {i : p_i >= T} with T the largest probability value
; whose tail mass sum(p_j >= T) is still >= top_p (bisection over the bit patterns of
; the non-negative floats, which sort like the values). Masses are summed in double,
; in index order. Not the min-p shortcut of shared/math.asm:sample_top_p.
; ============================================================================

bits 64
default rel

extern argmax_f32
extern softmax_avx2

section .text

global sample_logits
global rng_seed
global rng_next_f64

; ----------------------------------------------------------------------------
; void rng_seed(uint64 *state, uint64 seed) — state = splitmix64(seed), never 0
; ----------------------------------------------------------------------------
rng_seed:
    mov     rax, 0x9E3779B97F4A7C15
    add     rax, rsi
    mov     rdx, rax
    shr     rdx, 30
    xor     rax, rdx
    mov     rdx, 0xBF58476D1CE4E5B9
    imul    rax, rdx
    mov     rdx, rax
    shr     rdx, 27
    xor     rax, rdx
    mov     rdx, 0x94D049BB133111EB
    imul    rax, rdx
    mov     rdx, rax
    shr     rdx, 31
    xor     rax, rdx
    mov     edx, 1
    test    rax, rax
    cmovz   rax, rdx
    mov     [rdi], rax
    ret

; ----------------------------------------------------------------------------
; double rng_next_f64(uint64 *state) -> xmm0 in [0, 1): xorshift64* (12, 25, 27),
; top 53 bits of state * 0x2545F4914F6CDD1D. Clobbers rax, rdx.
; ----------------------------------------------------------------------------
rng_next_f64:
    mov     rax, [rdi]
    mov     rdx, rax
    shr     rdx, 12
    xor     rax, rdx
    mov     rdx, rax
    shl     rdx, 25
    xor     rax, rdx
    mov     rdx, rax
    shr     rdx, 27
    xor     rax, rdx
    mov     [rdi], rax
    mov     rdx, 0x2545F4914F6CDD1D
    imul    rax, rdx
    shr     rax, 11
    vcvtsi2sd xmm0, xmm0, rax           ; < 2^53: exact
    vmulsd  xmm0, xmm0, [rel d_2m53]
    ret

; ----------------------------------------------------------------------------
; uint64 sample_logits(const float *logits, float *probs, uint64 n, float temp,
;                      float top_p, uint64 *rng)
; rdi = logits, rsi = probs (room for 2n floats: probs, then u32 candidate ids),
; rdx = n >= 1, xmm0 = temp, xmm1 = top_p in (0, 1], rcx = rng state.
; temp <= 0 (or NaN): argmax of the logits, rng untouched. Otherwise:
;   p = softmax(logits / temp)                         (softmax_avx2, in probs)
;   candidates = ids with p >= (1 - top_p) / (n - 1)   (all of them if top_p >= 1,
;                n == 1, or their mass is < top_p): the nucleus is always inside
;   T = 0 if top_p >= 1, else the largest bit pattern with mass(T) >= top_p, where
;       mass(t) = sum of candidate p with bits(p) >= t
;   u = rng_next_f64; walking the candidates with bits(p) >= T in id order, return
;   the first one where the running sum > u * mass(T) (the last one if none).
; Returns the token id. Uses only the main thread.
; ----------------------------------------------------------------------------
sample_logits:
    vxorps  xmm2, xmm2, xmm2
    vucomiss xmm0, xmm2
    ja      .sample
    mov     rsi, rdx
    jmp     argmax_f32                  ; greedy (tail call)
.sample:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 24                     ; 48 + 24 + 8 (ret) = 80: aligned
    mov     r12, rdi                    ; logits
    mov     r13, rsi                    ; probs
    mov     r14, rdx                    ; n
    mov     r15, rcx                    ; rng
    lea     rbp, [r13 + r14 * 4]        ; u32 candidate ids
    vcvtss2sd xmm1, xmm1, xmm1
    vmovsd  [rsp], xmm1                 ; top_p (double)

    ; probs = logits * (1 / temp)
    vmovss  xmm2, [rel f_one]
    vdivss  xmm2, xmm2, xmm0
    xor     eax, eax
.scale:
    vmulss  xmm3, xmm2, [r12 + rax * 4]
    vmovss  [r13 + rax * 4], xmm3
    inc     rax
    cmp     rax, r14
    jb      .scale
    mov     rdi, r13
    mov     rsi, r14
    call    softmax_avx2

    ; cutoff c = (1 - top_p) / (n - 1); c = 0 keeps every id
    vxorpd  xmm4, xmm4, xmm4            ; c
    vmovsd  xmm1, [rsp]
    vucomisd xmm1, [rel d_one]
    jae     .have_c
    cmp     r14, 1
    jbe     .have_c
    vmovsd  xmm4, [rel d_one]
    vsubsd  xmm4, xmm4, xmm1
    lea     rax, [r14 - 1]
    vcvtsi2sd xmm5, xmm5, rax
    vdivsd  xmm4, xmm4, xmm5
.have_c:
    vmovsd  [rsp + 8], xmm4
.collect:
    xor     ebx, ebx                    ; candidates
    vxorpd  xmm6, xmm6, xmm6            ; their mass
    vmovsd  xmm4, [rsp + 8]
    xor     eax, eax
.col_lp:
    vcvtss2sd xmm5, xmm5, [r13 + rax * 4]
    vucomisd xmm5, xmm4
    jb      .col_next
    mov     [rbp + rbx * 4], eax
    inc     rbx
    vaddsd  xmm6, xmm6, xmm5
.col_next:
    inc     rax
    cmp     rax, r14
    jb      .col_lp
    vxorpd  xmm5, xmm5, xmm5
    vucomisd xmm4, xmm5
    je      .collected                  ; c = 0: every id is already a candidate
    vucomisd xmm6, [rsp]
    jae     .collected
    vxorpd  xmm4, xmm4, xmm4            ; rounding left the set short: keep every id
    vmovsd  [rsp + 8], xmm4
    jmp     .collect
.collected:

    ; T: bisection over [0, max bits] keeping mass(lo) >= top_p
    xor     r8d, r8d                    ; lo
    xor     r9d, r9d                    ; hi = max bits
    vmovsd  xmm1, [rsp]
    vucomisd xmm1, [rel d_one]
    jae     .have_t                     ; top_p >= 1: T = 0
    xor     ecx, ecx
.max_lp:
    mov     eax, [rbp + rcx * 4]
    mov     eax, [r13 + rax * 4]
    cmp     eax, r9d
    cmova   r9d, eax
    inc     rcx
    cmp     rcx, rbx
    jb      .max_lp
.bis_lp:
    cmp     r8d, r9d
    jae     .have_t
    mov     r10d, r9d
    sub     r10d, r8d
    inc     r10d
    shr     r10d, 1
    add     r10d, r8d                   ; mid = lo + (hi - lo + 1) / 2
    mov     edi, r10d
    call    .mass                       ; xmm0 = mass(mid)
    vucomisd xmm0, [rsp]
    jb      .bis_hi
    mov     r8d, r10d                   ; lo = mid
    jmp     .bis_lp
.bis_hi:
    lea     r9d, [r10 - 1]              ; hi = mid - 1
    jmp     .bis_lp
.have_t:
    mov     edi, r8d
    call    .mass
    vmovsd  [rsp + 16], xmm0            ; mass(T)
    mov     rdi, r15
    call    rng_next_f64
    vmulsd  xmm7, xmm0, [rsp + 16]      ; target
    vxorpd  xmm6, xmm6, xmm6            ; running sum
    xor     ecx, ecx
    xor     eax, eax                    ; last kept id
.pick_lp:
    cmp     rcx, rbx
    jae     .done
    mov     edx, [rbp + rcx * 4]
    mov     r9d, [r13 + rdx * 4]
    inc     rcx
    cmp     r9d, r8d
    jb      .pick_lp
    mov     eax, edx
    vmovd   xmm5, r9d
    vcvtss2sd xmm5, xmm5, xmm5
    vaddsd  xmm6, xmm6, xmm5
    vucomisd xmm6, xmm7
    jbe     .pick_lp
.done:
    add     rsp, 24
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    vzeroupper
    ret

; local: xmm0 = sum of candidate p with bits(p) >= edi (double, id order).
; Uses rbx (count), rbp (ids), r13 (probs); clobbers rax, rdx, r11, xmm5.
.mass:
    vxorpd  xmm0, xmm0, xmm0
    xor     r11d, r11d
.m_lp:
    cmp     r11, rbx
    jae     .m_done
    mov     eax, [rbp + r11 * 4]
    mov     edx, [r13 + rax * 4]
    inc     r11
    cmp     edx, edi
    jb      .m_lp
    vmovd   xmm5, edx
    vcvtss2sd xmm5, xmm5, xmm5
    vaddsd  xmm0, xmm0, xmm5
    jmp     .m_lp
.m_done:
    ret

section .rodata
align 8
d_one:      dq 1.0
d_2m53:     dq 0x3CA0000000000000           ; 2^-53
f_one:      dd 1.0
