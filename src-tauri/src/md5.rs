//! 依赖无关的 MD5（RFC 1321）实现。
//!
//! 只用于文档身份哈希：前端原先在 JS 里逐块算 45MB PDF 要 1.1s 以上，
//! 下移到 Rust 后降到几十毫秒。哈希值与 node:crypto 的 md5 逐位一致，
//! 否则批注缓存文件名会错位（丢批注）。
//!
//! 不引入 md-5 crate：构建环境离线，Cargo registry 中没有该依赖。
//!
//! 提供增量接口 Md5::update / final_hex：大文档（实测 192MB）不必
//! `std::fs::read` 整份进内存再复制一份补齐缓冲，畸形/超大文件也不再因
//! 内存峰值导致后台哈希失败——那会让 fileMd5 永久为 null，批注缓存 id
//! 退化成按标签序号，翻页恢复就对不上了。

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

const INIT: [u32; 4] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];

/// 增量 MD5。缓冲固定 64 字节，处理任意长度输入都不按长度分配内存。
pub struct Md5 {
    state: [u32; 4],
    buf: [u8; 64],
    buf_len: usize,
    /// 字节长度，用 wrapping 累加（u64 对任何实际文件都不会溢出）
    len: u64,
}

impl Default for Md5 {
    fn default() -> Self { Self::new() }
}

impl Md5 {
    pub fn new() -> Self {
        Self { state: INIT, buf: [0; 64], buf_len: 0, len: 0 }
    }

    /// 喂入任意长度的数据块；可分多次调用，结果与一次性 md5_hex 逐位一致。
    pub fn update(&mut self, mut data: &[u8]) {
        self.len = self.len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let (block, rest) = data.split_at(64);
            Self::compress(&mut self.state, block);
            data = rest;
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    /// 补齐并输出 32 位小写十六进制摘要。消费自身，避免重复 final。
    pub fn final_hex(mut self) -> String {
        let bit_len = self.len.wrapping_mul(8);
        let used = self.buf_len;
        // 0x80 + 0…0 + 8 字节小端 bit 长度：used<56 时补到 64，否则补到 128。
        let zeros = if used < 56 { 55 - used } else { 119 - used };
        let total = used + 1 + zeros + 8;
        let mut tail = [0u8; 128];
        tail[..used].copy_from_slice(&self.buf[..used]);
        tail[used] = 0x80;
        // tail[used+1 .. used+1+zeros] 已是 0
        tail[used + 1 + zeros..used + 9 + zeros].copy_from_slice(&bit_len.to_le_bytes());
        for chunk in tail[..total].chunks_exact(64) {
            Self::compress(&mut self.state, chunk);
        }
        let mut out = String::with_capacity(32);
        for word in self.state {
            // 摘要按 little-endian 字节序输出。在小端机上 to_le() 是恒等操作，
            // 必须显式换字节（等价于 to_be()），否则会打印成 "d98c1dd4…" 而不是 "d41d8cd9…"
            out.push_str(&format!("{:08x}", word.swap_bytes()));
        }
        out
    }

    fn compress(st: &mut [u32; 4], chunk: &[u8]) {
        let mut m = [0u32; 16];
        for (i, word) in m.iter_mut().enumerate() {
            let off = i * 4;
            *word = u32::from_le_bytes([chunk[off], chunk[off + 1], chunk[off + 2], chunk[off + 3]]);
        }
        let (mut a0, mut b0, mut c0, mut d0) = (st[0], st[1], st[2], st[3]);
        for i in 0..64 {
            let (f, g) = if i < 16 {
                ((b0 & c0) | (!b0 & d0), i)
            } else if i < 32 {
                ((d0 & b0) | (!d0 & c0), (5 * i + 1) % 16)
            } else if i < 48 {
                (b0 ^ c0 ^ d0, (3 * i + 5) % 16)
            } else {
                (c0 ^ (b0 | !d0), (7 * i) % 16)
            };
            let tmp = d0;
            d0 = c0;
            c0 = b0;
            // rotate 只作用于 (a + F + K + M)，最后再累加到 b（RFC 1321）
            let t = a0
                .wrapping_add(f)
                .wrapping_add(K[i])
                .wrapping_add(m[g])
                .rotate_left(S[i]);
            b0 = b0.wrapping_add(t);
            a0 = tmp;
        }
        st[0] = st[0].wrapping_add(a0);
        st[1] = st[1].wrapping_add(b0);
        st[2] = st[2].wrapping_add(c0);
        st[3] = st[3].wrapping_add(d0);
    }
}

/// 一次性哈希（小输入 / 测试用）。大文件请自己 Md5::update 分块喂入。
pub fn md5_hex(data: &[u8]) -> String {
    let mut h = Md5::new();
    h.update(data);
    h.final_hex()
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
            // 增量调用必须和一次性完全一致：这是大文件分块读取的正确性前提
            let mut h = Md5::new();
            let mut off = 0;
            for step in [1usize, 7, 64, 129, 3, 1000] {
                while off < n {
                    let end = (off + step).min(n);
                    h.update(&data[off..end]);
                    off = end;
                }
            }
            assert_eq!(h.final_hex(), want, "streamed n={}", n);
        }
    }
}
