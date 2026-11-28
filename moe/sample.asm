; ============================================================================
; sample.asm — next-token choice (design spec section 5, step 4): greedy argmax, or
; temperature + top-p (nucleus) with a seeded xorshift64* generator. It runs on the
; main thread after the forward pass, so the same seed gives the same tokens for any
; number of threads (spec section 10).
; Top-p is exact: the nucleus is {i : p_i >= T} with T the largest probability value
; whose tail mass sum(p_j >= T) is still >= top_p (bisection over the bit patterns of
; the non-negative floats, which sort like the values). Masses are summed in double,
; in index order (no min-p shortcut).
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
; rdi = logits, rsi = probs (room for 2n floats: probs, then a scratch copy of the
; candidate probabilities), rdx = n >= 1, xmm0 = temp, xmm1 = top_p in (0, 1],
; rcx = rng state.
; temp < 1e-6 (or NaN): argmax of the logits, rng untouched. The cut keeps logits / temp
; finite (overflow needs |logit| > 3.4e32); below it the draw is greedy in all but name.
; Otherwise:
;   p = softmax(logits / temp)                         (softmax_avx2, in probs)
;   candidates = ids with p >= (1 - top_p) / (n - 1)   (all of them if top_p >= 1,
;                n == 1, or their mass is < top_p): the nucleus is always inside.
;                NaN p is never a candidate; no candidate at all (every p NaN, from
;                +-inf / NaN logits, or top_p NaN): argmax of the logits, rng untouched.
;   T = 0 if top_p >= 1, else the largest bit pattern with mass(T) >= top_p, where
;       mass(t) = sum of candidate p with bits(p) >= t (double, sequential, id order)
;   u = rng_next_f64; walking the candidates with bits(p) >= T in id order, return
;   the first one where the running sum > u * mass(T) (the last one if none).
; Threshold semantics: every id tied with the smallest kept probability is kept, even
; when a shorter prefix of a stable sort would already reach top_p.
; Speed (same result, bit for bit): the candidate p are compacted into the scratch, the
; bisection runs on [bits(min candidate), bits(max candidate)] (mass is constant below
; the minimum, so the kept set and mass(T) do not change), and when every candidate is
; a finite float >= 2^-29 with total < 2, every subset sum is an exact multiple of 2^-52
; below 2, so mass() is summed 16-wide in any order with no rounding at all (checking
; the rounded sequential total is enough: the first partial sum >= 2 rounds to >= 2,
; so a computed total < 2 implies the exact total < 2); otherwise
; mass() stays the sequential branchless sum and each pass of the search evaluates 8
; thresholds at once (one sequential double lane per threshold).
; Returns the token id. Uses only the main thread.
; ----------------------------------------------------------------------------
sample_logits:
    vucomiss xmm0, [rel f_temp_min]
    jae     .sample
    mov     rsi, rdx
    jmp     argmax_f32                  ; greedy (tail call)
.sample:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 72                     ; 48 + 72 + 8 (ret) = 128: aligned
    mov     r12, rdi                    ; logits
    mov     r13, rsi                    ; probs
    mov     r14, rdx                    ; n
    mov     r15, rcx                    ; rng
    lea     rbp, [r13 + r14 * 4]        ; u32 bits of the candidate p, id order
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
.collect:                               ; branchless: adding +0.0 leaves the sum as is
    xor     ebx, ebx                    ; candidates
    vxorpd  xmm6, xmm6, xmm6            ; their mass
    vmovsd  xmm4, [rsp + 8]
    xor     eax, eax
.col_lp:
    mov     edx, [r13 + rax * 4]
    vmovd   xmm5, edx
    vcvtss2sd xmm5, xmm5, xmm5
    vcmpsd  xmm3, xmm4, xmm5, 0x12      ; LE_OQ: c <= p (false for NaN)
    vandpd  xmm3, xmm3, xmm5            ; p or +0.0
    vaddsd  xmm6, xmm6, xmm3
    mov     [rbp + rbx * 4], edx        ; overwritten next time unless p is a candidate
    vucomisd xmm5, xmm4                 ; CF = 0 iff p >= c
    sbb     rbx, -1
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
    test    rbx, rbx
    jz      .no_cand

    ; r8d = min, r9d = max candidate bits (unsigned)
    mov     r8d, -1
    xor     r9d, r9d
    xor     ecx, ecx
.mm_lp:
    mov     eax, [rbp + rcx * 4]
    cmp     eax, r8d
    cmovb   r8d, eax
    cmp     eax, r9d
    cmova   r9d, eax
    inc     rcx
    cmp     rcx, rbx
    jb      .mm_lp
    lea     rsi, [rel .mass_seq]        ; rsi = mass routine
    cmp     r8d, 0x31000000             ; 2^-29
    jb      .have_mass
    cmp     r9d, 0x7F800000
    jae     .have_mass
    vucomisd xmm6, [rel d_two]
    jae     .have_mass
    lea     rsi, [rel .mass_vec]        ; exact case
.have_mass:

    ; T: search over [min bits, max bits] keeping mass(lo) >= top_p
    vmovsd  xmm1, [rsp]
    vucomisd xmm1, [rel d_one]
    jae     .have_t                     ; top_p >= 1: T = min bits keeps every candidate
    lea     rax, [rel .mass_vec]
    cmp     rsi, rax
    je      .bis_lp
    cmp     r9d, 0x7F800000
    jae     .bis_lp                     ; not every candidate finite and >= +0
    ; sequential sums: 8 thresholds per pass, one double lane each (every lane is the
    ; .mass_seq sum of its threshold: for p in [+0, inf) and t <= max bits,
    ; bits(p) >= t is p >= float(t)); mass is monotone in t, so the lanes that reach
    ; top_p are a prefix and the search lands on the same T as the bisection.
.k_lp:
    cmp     r8d, r9d
    jae     .have_t
    mov     r10d, r9d
    sub     r10d, r8d                   ; d = hi - lo
    xor     ecx, ecx
.k_thr:
    lea     rax, [rcx + 1]
    imul    rax, r10
    add     rax, 7
    shr     rax, 3
    add     eax, r8d                    ; t_j = lo + ceil(d * j / 8), in (lo, hi]
    mov     [rsp + 32 + rcx * 4], eax
    inc     ecx
    cmp     ecx, 8
    jb      .k_thr
    vcvtps2pd ymm12, [rsp + 32]         ; float(t_1..t_4), finite
    vcvtps2pd ymm13, [rsp + 48]         ; float(t_5..t_8)
    vxorpd  ymm8, ymm8, ymm8
    vxorpd  ymm9, ymm9, ymm9
    xor     r11d, r11d
.k_sum:
    vbroadcastss xmm2, [rbp + r11 * 4]
    vcvtps2pd ymm2, xmm2
    vcmppd  ymm3, ymm2, ymm12, 0x1D     ; GE_OQ: p >= t_j
    vcmppd  ymm4, ymm2, ymm13, 0x1D
    vandpd  ymm3, ymm3, ymm2
    vandpd  ymm4, ymm4, ymm2
    vaddpd  ymm8, ymm8, ymm3
    vaddpd  ymm9, ymm9, ymm4
    inc     r11
    cmp     r11, rbx
    jb      .k_sum
    vbroadcastsd ymm2, [rsp]
    vcmppd  ymm8, ymm8, ymm2, 0x1D      ; GE_OQ: mass >= top_p
    vcmppd  ymm9, ymm9, ymm2, 0x1D
    vmovmskpd eax, ymm8
    vmovmskpd edx, ymm9
    shl     edx, 4
    or      eax, edx
    popcnt  ecx, eax                    ; m = thresholds that keep top_p
    jrcxz   .k_hi
    mov     r8d, [rsp + 28 + rcx * 4]   ; lo = t_m
.k_hi:
    cmp     ecx, 8
    jae     .k_lp
    mov     r9d, [rsp + 32 + rcx * 4]
    dec     r9d                         ; hi = t_(m+1) - 1
    jmp     .k_lp
.bis_lp:
    cmp     r8d, r9d
    jae     .have_t
    mov     r10d, r9d
    sub     r10d, r8d
    inc     r10d
    shr     r10d, 1
    add     r10d, r8d                   ; mid = lo + (hi - lo + 1) / 2
    mov     edi, r10d
    call    rsi                         ; xmm0 = mass(mid)
    vucomisd xmm0, [rsp]
    jb      .bis_hi
    mov     r8d, r10d                   ; lo = mid
    jmp     .bis_lp
.bis_hi:
    lea     r9d, [r10 - 1]              ; hi = mid - 1
    jmp     .bis_lp
.have_t:
    mov     edi, r8d
    call    rsi
    vmovsd  [rsp + 16], xmm0            ; mass(T)
    mov     rdi, r15
    call    rng_next_f64
    vmulsd  xmm7, xmm0, [rsp + 16]      ; target >= 0
    vxorpd  xmm6, xmm6, xmm6            ; running sum
    xor     ecx, ecx                    ; candidate index
    xor     r10d, r10d                  ; last kept index (T <= max: one is kept)
.pick_lp:                               ; the sum only moves on kept ones, so it first
    mov     edx, [rbp + rcx * 4]        ; passes the target on a kept candidate
    xor     eax, eax
    cmp     edx, r8d
    cmovae  eax, edx
    cmovae  r10, rcx
    vmovd   xmm5, eax
    vcvtss2sd xmm5, xmm5, xmm5
    vaddsd  xmm6, xmm6, xmm5
    vucomisd xmm6, xmm7
    ja      .picked
    inc     rcx
    cmp     rcx, rbx
    jb      .pick_lp
    mov     rcx, r10
.picked:
    ; id of candidate number rcx: same test as .collect, counted in id order
    vmovsd  xmm4, [rsp + 8]
    xor     eax, eax                    ; id
    xor     edx, edx                    ; candidates in [0, id]
.map_lp:
    vmovss  xmm5, [r13 + rax * 4]       ; full write: no chain through xmm5
    vcvtss2sd xmm5, xmm5, xmm5
    vucomisd xmm5, xmm4
    sbb     rdx, -1
    cmp     rdx, rcx
    ja      .done
    inc     rax
    jmp     .map_lp
.done:
    add     rsp, 72
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    vzeroupper
    ret
.no_cand:                               ; nothing to sample from: greedy
    mov     rdi, r12
    mov     rsi, r14
    add     rsp, 72
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    vzeroupper
    jmp     argmax_f32

; local: xmm0 = sum of candidate p with bits(p) >= edi (double, sequential, id order;
; the others add +0.0). Uses rbx (count), rbp (bits); clobbers rax, rdx, r11, xmm5.
.mass_seq:
    vxorpd  xmm0, xmm0, xmm0
    xor     r11d, r11d
.ms_lp:
    mov     edx, [rbp + r11 * 4]
    xor     eax, eax
    cmp     edx, edi
    cmovae  eax, edx
    vmovd   xmm5, eax
    vcvtss2sd xmm5, xmm5, xmm5
    vaddsd  xmm0, xmm0, xmm5
    inc     r11
    cmp     r11, rbx
    jb      .ms_lp
    ret

; local: same sum when every candidate is in [2^-29, inf) and the total is < 2, so
; each partial sum is exact and the order does not matter. edi >= 2^-29 bits, so the
; signed compares are right. Clobbers rax, rdx, r11, ymm1-3, ymm5, ymm8-11.
.mass_vec:
    lea     eax, [rdi - 1]
    vmovd   xmm1, eax
    vpbroadcastd ymm1, xmm1             ; t - 1
    vxorpd  ymm8, ymm8, ymm8
    vxorpd  ymm9, ymm9, ymm9
    vxorpd  ymm10, ymm10, ymm10
    vxorpd  ymm11, ymm11, ymm11
    xor     r11d, r11d
.mv_lp:
    lea     rax, [r11 + 16]
    cmp     rax, rbx
    ja      .mv_red
    vmovdqu ymm2, [rbp + r11 * 4]
    vpcmpgtd ymm3, ymm2, ymm1           ; bits >= t
    vpand   ymm2, ymm2, ymm3
    vcvtps2pd ymm3, xmm2
    vaddpd  ymm8, ymm8, ymm3
    vextracti128 xmm2, ymm2, 1
    vcvtps2pd ymm2, xmm2
    vaddpd  ymm9, ymm9, ymm2
    vmovdqu ymm2, [rbp + r11 * 4 + 32]
    vpcmpgtd ymm3, ymm2, ymm1
    vpand   ymm2, ymm2, ymm3
    vcvtps2pd ymm3, xmm2
    vaddpd  ymm10, ymm10, ymm3
    vextracti128 xmm2, ymm2, 1
    vcvtps2pd ymm2, xmm2
    vaddpd  ymm11, ymm11, ymm2
    mov     r11, rax
    jmp     .mv_lp
.mv_red:
    vaddpd  ymm8, ymm8, ymm9
    vaddpd  ymm10, ymm10, ymm11
    vaddpd  ymm8, ymm8, ymm10
    vextractf128 xmm9, ymm8, 1
    vaddpd  xmm8, xmm8, xmm9
    vunpckhpd xmm9, xmm8, xmm8
    vaddsd  xmm0, xmm8, xmm9
.mv_tail:
    cmp     r11, rbx
    jae     .mv_done
    mov     edx, [rbp + r11 * 4]
    xor     eax, eax
    cmp     edx, edi
    cmovae  eax, edx
    vmovd   xmm5, eax
    vcvtss2sd xmm5, xmm5, xmm5
    vaddsd  xmm0, xmm0, xmm5
    inc     r11
    jmp     .mv_tail
.mv_done:
    ret

section .rodata
align 8
d_one:      dq 1.0
d_two:      dq 2.0
d_2m53:     dq 0x3CA0000000000000           ; 2^-53
f_one:      dd 1.0
f_temp_min: dd 1.0e-6
