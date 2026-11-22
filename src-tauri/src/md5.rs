//! 依赖无关的 MD5（RFC 1321）实现。
//!
//! 只用于文档身份哈希：前端原先在 JS 里逐块算 45MB PDF 要 1.1s 以上，
//! 下移到 Rust 后降到几十毫秒。哈希值与 node:crypto 的 md5 逐位一致，
//! 否则批注缓存文件名会错位（丢批注）。
//!
//! 不引入 md-5 crate：构建环境离线，Cargo registry 中没有该依赖。

const S: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const K: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/// 返回 32 位小写十六进制 MD5。
pub fn md5_hex(data: &[u8]) -> String {
    let bit_len = (data.len() as u64).wrapping_mul(8);

    // 补齐：0x80 + 若干 0 + 8 字节小端 bit 长度。
    let mut padded = Vec::with_capacity((data.len() / 64 + 2) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_le_bytes());

    let (mut a0, mut b0, mut c0, mut d0) = (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);

    for chunk in padded.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, word) in m.iter_mut().enumerate() {
            let off = i * 4;
            *word = u32::from_le_bytes([chunk[off], chunk[off + 1], chunk[off + 2], chunk[off + 3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = if i < 16 {
                ((b & c) | (!b & d), i)
            } else if i < 32 {
                ((d & b) | (!d & c), (5 * i + 1) % 16)
            } else if i < 48 {
                (b ^ c ^ d, (3 * i + 5) % 16)
            } else {
                (c ^ (b | !d), (7 * i) % 16)
            };
            let tmp = d;
            d = c;
            c = b;
            // rotate 只作用于 (a + F + K + M)，最后再累加到 b（RFC 1321）
            let t = a
                .wrapping_add(f)
                .wrapping_add(K[i])
                .wrapping_add(m[g])
                .rotate_left(S[i]);
            b = b.wrapping_add(t);
            a = tmp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = String::with_capacity(32);
    for word in [a0, b0, c0, d0] {
        // 摘要按 little-endian 字节序输出。在小端机上 to_le() 是恒等操作，
        // 必须显式换字节（等价于 to_be()），否则会打印成 "d98c1dd4…" 而不是 "d41d8cd9…"
        out.push_str(&format!("{:08x}", word.swap_bytes()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn md5(s: &str) -> String {
        md5_hex(s.as_bytes())
    }

    #[test]
    fn rfc_vectors() {
        assert_eq!(md5(""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5("a"), "0cc175b9c0f1b6a831c399e269772661");
        assert_eq!(md5("abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(md5("message digest"), "f96b697d7cb7938d525a2f31aaf161d0");
        assert_eq!(md5("abcdefghijklmnopqrstuvwxyz"), "c3fcd3d76192e4007dfb496cca67e13b");
        assert_eq!(
            md5("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"),
            "d174ab98d277d9f5a5611c2c9f419d9f"
        );
    }

    #[test]
    fn padding_boundaries() {
        // 跨 56/64/128 字节补齐边界。期望值用 node:crypto 逐项生成，
        // 与前端 main.js 的 JS MD5 共用同一套对照数据。
        let cases: [(usize, &str); 13] = [
            (55, "2e9bb1851f0009cb337c0bde4ee97c79"),
            (56, "426eaff0e29e3334f272617d82bd136e"),
            (57, "370987367d3ca3d41661b361e4f2ad6a"),
            (63, "3c258609352d92c0df0f8ed151730ab7"),
            (64, "88de85e56b5286ff436335e29bff11a9"),
            (65, "8936c84aef51f6266e5d4d4a4bf1fffc"),
            (119, "7612058a3e3f804b2d4a6973ba067dd9"),
            (120, "1f4e93498339f989e7c8a0a174ceb6fb"),
            (121, "9b8dfa5aa2c6ec8f77ccc8d3e4344c73"),
            (127, "a376caec3fc5c96cbbb43f3a6dfebcf2"),
            (128, "5e20ca9ac817f97ad5f38fbe1ce6bd88"),
            (129, "15b067578b593c30ae9fa60755e043ce"),
            (4096, "52f11798512244e046bce5d0e65425b6"),
        ];
        for (n, want) in cases {
            let data: Vec<u8> = (0..n).map(|i| (i * 2654435761) as u8).collect();
            assert_eq!(md5_hex(&data), want, "n={}", n);
        }
    }
}
