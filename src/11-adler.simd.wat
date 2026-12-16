
  ;; Adler-32 (RFC 1950), fixed-width SIMD (v128) version.
  ;; A block is at most NMAX = 5552 bytes (= 347 * 16), the largest n with
  ;;   255*n*(n+1)/2 + (n+1)*65520 <= 2^32-1,
  ;; so the exact (un-reduced) s2 of a block fits in u32.  For the k =
  ;; 16*m leading bytes of a block, with s1 = value before the block:
  ;;   s1' = s1 + sum(b)
  ;;   s2' = s2 + k*s1 + 16 * sum_j (bytes before 16-byte group j) + sum_j sum_i (16-i)*b[j][i]
  ;; vs1 holds per-lane byte sums, vps the running sum of vs1 *before* each
  ;; group (so 16*hsum(vps) is the middle term), vs2 the weighted sums
  ;; (i32x4.dot_i16x8_s on zero-extended bytes: operands <= 255*16, no
  ;; i16 overflow, pair sums <= 2*255*16).  All partial sums are <= the
  ;; exact s2' < 2^32, so u32 arithmetic is exact.  The <16-byte tail and
  ;; the modulo are scalar.
  ;; Bounds: reads [p, p+len) only (16-byte loads never pass p+k <= p+len).
  (func $adler32 (param $a i32) (param $p i32) (param $len i32) (result i32)
    (local $s1 i32) (local $s2 i32) (local $n i32) (local $k i32) (local $end i32)
    (local $v v128) (local $vs1 v128) (local $vps v128) (local $vs2 v128) (local $lo v128) (local $hi v128)
    (local.set $s1 (i32.and (local.get $a) (i32.const 0xffff)))
    (local.set $s2 (i32.shr_u (local.get $a) (i32.const 16)))
    (block $done (loop $blk
      (br_if $done (i32.eqz (local.get $len)))
      (local.set $n (select (local.get $len) (i32.const 5552) (i32.lt_u (local.get $len) (i32.const 5552))))
      (local.set $len (i32.sub (local.get $len) (local.get $n)))
      (if (local.tee $k (i32.and (local.get $n) (i32.const -16)))
        (then
          (local.set $n (i32.sub (local.get $n) (local.get $k)))
          (local.set $s2 (i32.add (local.get $s2) (i32.mul (local.get $s1) (local.get $k))))
          (local.set $vs1 (v128.const i32x4 0 0 0 0))
          (local.set $vps (v128.const i32x4 0 0 0 0))
          (local.set $vs2 (v128.const i32x4 0 0 0 0))
          (local.set $end (i32.add (local.get $p) (local.get $k)))
          (loop $l16
            (local.set $v (v128.load align=1 (local.get $p)))
            (local.set $vps (i32x4.add (local.get $vps) (local.get $vs1)))
            (local.set $lo (i16x8.extend_low_i8x16_u (local.get $v)))
            (local.set $hi (i16x8.extend_high_i8x16_u (local.get $v)))
            (local.set $vs1 (i32x4.add (local.get $vs1)
              (i32x4.extadd_pairwise_i16x8_u (i16x8.add (local.get $lo) (local.get $hi)))))
            (local.set $vs2 (i32x4.add (local.get $vs2) (i32x4.add
              (i32x4.dot_i16x8_s (local.get $lo) (v128.const i16x8 16 15 14 13 12 11 10 9))
              (i32x4.dot_i16x8_s (local.get $hi) (v128.const i16x8 8 7 6 5 4 3 2 1)))))
            (br_if $l16 (i32.lt_u (local.tee $p (i32.add (local.get $p) (i32.const 16))) (local.get $end))))
          (local.set $s1 (i32.add (local.get $s1) (call $hsum (local.get $vs1))))
          (local.set $s2 (i32.add (local.get $s2)
            (i32.add (i32.shl (call $hsum (local.get $vps)) (i32.const 4)) (call $hsum (local.get $vs2)))))))
      (block $t1 (loop $l1
        (br_if $t1 (i32.eqz (local.get $n)))
        (local.set $s1 (i32.add (local.get $s1) (i32.load8_u (local.get $p))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (local.set $n (i32.sub (local.get $n) (i32.const 1)))
        (br $l1)))
      (local.set $s1 (i32.rem_u (local.get $s1) (i32.const 65521)))
      (local.set $s2 (i32.rem_u (local.get $s2) (i32.const 65521)))
      (br $blk)))
    (i32.or (i32.shl (local.get $s2) (i32.const 16)) (local.get $s1)))
  (func $hsum (param $v v128) (result i32)
    (i32.add (i32.add (i32x4.extract_lane 0 (local.get $v)) (i32x4.extract_lane 1 (local.get $v)))
             (i32.add (i32x4.extract_lane 2 (local.get $v)) (i32x4.extract_lane 3 (local.get $v)))))
