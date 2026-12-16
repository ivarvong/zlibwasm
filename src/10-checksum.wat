
  ;; =====================================================================
  ;; checksums
  ;; =====================================================================
  ;; CRC-32 (IEEE 802.3, reflected, poly 0xEDB88320), slice-by-8.
  ;; Table index is always (x & 255) << 2 plus a constant table base, so
  ;; every table load is inside CRCTAB (8 * 1024 bytes).
  (func $crc_init
    (local $n i32) (local $c i32) (local $k i32)
    (loop $ln
      (local.set $c (local.get $n))
      (local.set $k (i32.const 8))
      (loop $lk
        (local.set $c (i32.xor (i32.shr_u (local.get $c) (i32.const 1))
                               (i32.and (i32.const 0xEDB88320) (i32.sub (i32.const 0) (i32.and (local.get $c) (i32.const 1))))))
        (br_if $lk (local.tee $k (i32.sub (local.get $k) (i32.const 1)))))
      (i32.store (i32.add (i32.const %CRCTAB%) (i32.shl (local.get $n) (i32.const 2))) (local.get $c))
      (br_if $ln (i32.lt_u (local.tee $n (i32.add (local.get $n) (i32.const 1))) (i32.const 256))))
    ;; T[k][n] = (T[k-1][n] >>> 8) ^ T[0][T[k-1][n] & 255]; flat index n in 256..2047
    (local.set $n (i32.const 256))
    (loop $l2
      (local.set $c (i32.load (i32.add (i32.const %CRCTAB%-1024) (i32.shl (local.get $n) (i32.const 2)))))
      (i32.store (i32.add (i32.const %CRCTAB%) (i32.shl (local.get $n) (i32.const 2)))
        (i32.xor (i32.shr_u (local.get $c) (i32.const 8))
                 (i32.load (i32.add (i32.const %CRCTAB%) (i32.shl (i32.and (local.get $c) (i32.const 255)) (i32.const 2))))))
      (br_if $l2 (i32.lt_u (local.tee $n (i32.add (local.get $n) (i32.const 1))) (i32.const 2048)))))

  (func $crc32 (param $crc i32) (param $p i32) (param $len i32) (result i32)
    (local $a i32) (local $b i32)
    (local.set $crc (i32.xor (local.get $crc) (i32.const -1)))
    (block $t (loop $l8
      (br_if $t (i32.lt_u (local.get $len) (i32.const 8)))
      (local.set $a (i32.xor (i32.load align=1 (local.get $p)) (local.get $crc)))
      (local.set $b (i32.load align=1 (i32.add (local.get $p) (i32.const 4))))
      (local.set $crc
        (i32.xor
          (i32.xor
            (i32.xor (i32.load (i32.add (i32.const %CRCTAB%+7168) (i32.shl (i32.and (local.get $a) (i32.const 255)) (i32.const 2))))
                     (i32.load (i32.add (i32.const %CRCTAB%+6144) (i32.shl (i32.and (i32.shr_u (local.get $a) (i32.const 8)) (i32.const 255)) (i32.const 2)))))
            (i32.xor (i32.load (i32.add (i32.const %CRCTAB%+5120) (i32.shl (i32.and (i32.shr_u (local.get $a) (i32.const 16)) (i32.const 255)) (i32.const 2))))
                     (i32.load (i32.add (i32.const %CRCTAB%+4096) (i32.shl (i32.shr_u (local.get $a) (i32.const 24)) (i32.const 2))))))
          (i32.xor
            (i32.xor (i32.load (i32.add (i32.const %CRCTAB%+3072) (i32.shl (i32.and (local.get $b) (i32.const 255)) (i32.const 2))))
                     (i32.load (i32.add (i32.const %CRCTAB%+2048) (i32.shl (i32.and (i32.shr_u (local.get $b) (i32.const 8)) (i32.const 255)) (i32.const 2)))))
            (i32.xor (i32.load (i32.add (i32.const %CRCTAB%+1024) (i32.shl (i32.and (i32.shr_u (local.get $b) (i32.const 16)) (i32.const 255)) (i32.const 2))))
                     (i32.load (i32.add (i32.const %CRCTAB%) (i32.shl (i32.shr_u (local.get $b) (i32.const 24)) (i32.const 2))))))))
      (local.set $p (i32.add (local.get $p) (i32.const 8)))
      (local.set $len (i32.sub (local.get $len) (i32.const 8)))
      (br $l8)))
    (block $t1 (loop $l1
      (br_if $t1 (i32.eqz (local.get $len)))
      (local.set $crc (i32.xor (i32.shr_u (local.get $crc) (i32.const 8))
        (i32.load (i32.add (i32.const %CRCTAB%) (i32.shl (i32.and (i32.xor (local.get $crc) (i32.load8_u (local.get $p))) (i32.const 255)) (i32.const 2))))))
      (local.set $p (i32.add (local.get $p) (i32.const 1)))
      (local.set $len (i32.sub (local.get $len) (i32.const 1)))
      (br $l1)))
    (i32.xor (local.get $crc) (i32.const -1)))

  ;; host-facing wrappers: [p, p+len) must lie inside linear memory, else
  ;; the input checksum is returned unchanged and usage_error() reads 1.
  (func $range_ok (param $p i32) (param $len i32) (result i32)
    (i32.and (i32.le_u (local.get $p) (i32.const %MEM%))
             (i32.le_u (local.get $len) (i32.sub (i32.const %MEM%) (local.get $p)))))
  (func (export "adler32") (param $a i32) (param $p i32) (param $len i32) (result i32)
    (if (i32.eqz (call $range_ok (local.get $p) (local.get $len)))
      (then (global.set $uerr (i32.const 1)) (return (local.get $a))))
    (call $adler32 (local.get $a) (local.get $p) (local.get $len)))
  (func (export "crc32") (param $c i32) (param $p i32) (param $len i32) (result i32)
    (if (i32.eqz (call $range_ok (local.get $p) (local.get $len)))
      (then (global.set $uerr (i32.const 1)) (return (local.get $c))))
    (call $crc32 (local.get $c) (local.get $p) (local.get $len)))
