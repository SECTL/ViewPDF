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

// ==================== 文档采样指纹 ====================
//
// 目的：URL 流式打开时整份 MD5 只能在后台算，打开那一刻 fileMd5 还是 null。
// 采样指纹是 O(1) 的内容标识（文件大小 + 头/中/尾若干固定块），同步可得，
// 用来在 MD5 到达前稳定标识文档；整份 MD5 到达后仍作为更强的别名并存。
//
// 碰撞口径（详见 dev-tools/perf-audit/fixes/fingerprint.md）：
//  - 大小不同 → 输入不同，必然不同；
//  - 大小相同、差异落在采样块内 → 意外碰撞概率 ~2^-128（MD5 的摘要空间）；
//  - 差异只落在未采样区间 → 按设计不可见。采样覆盖率 = 采样块数×块大小/文件大小
//    （105MB 约 1%，小文件 ≤ 采样总量时是全覆盖）。所以它只是**身份快键**，
//    不是安全校验；完整 MD5 仍在后台算并写入别名。

/// 采样指纹算法标识：写进摘要输入，换算法时旧指纹自动全部失效（而不是静默错配）。
pub const FP_ALGO: &str = "md5-sampled-v1";
/// 每个采样块的字节数。固定值，不随文件大小变化。
pub const FP_BLOCK: u64 = 64 * 1024;
/// 采样块数量上限：总成本 ≈ FP_BLOCK × FP_SAMPLES = 1MB，与文件大小无关。
pub const FP_SAMPLES: u64 = 16;

/// 计算采样块偏移：均匀覆盖 [0, size-FP_BLOCK]，首块与尾块必含。
///
/// 只做纯计算，方便单测；真正的读盘在 lib.rs。文件不超过总采样预算时按块连续
/// 覆盖全文（小文件天然精确）；超过时块数与文件大小无关，O(FP_SAMPLES)。
pub fn sample_offsets(size: u64, block: u64, samples: u64) -> Vec<u64> {
    if size == 0 || block == 0 || samples == 0 {
        return Vec::new();
    }
    // 小文件：总采样预算就够覆盖全文，按块连续读完（100% 覆盖，短文件天然精确）。
    if size <= block.saturating_mul(samples) {
        let mut out = Vec::new();
        let mut off = 0u64;
        while off < size {
            out.push(off);
            off += block;
        }
        return out;
    }
    let span = size - block;
    let steps = samples.saturating_sub(1).max(1);
    // 向上取整，再至少一个块：块之间不重叠。
    let step = span.div_ceil(steps).max(block);
    let mut out = Vec::with_capacity(samples as usize + 1);
    let mut off = 0u64;
    while off < span {
        out.push(off);
        off = off.saturating_add(step);
    }
    // 尾块必须单独兜住：上面按 step 走可能跳过 span（例如 span 不是 step 的整数倍）。
    out.push(span);
    out.dedup();
    out
}

/// 采样指纹的增量哈希器：把「算法 + 总大小 + 每个采样块的偏移/长度/内容」喂进 MD5。
///
/// 偏移与长度也进摘要：否则把同一段字节搬到另一个位置会得到相同指纹，
/// 而两个文件的差异恰好是「块移动」时不该被当成同一份文档。
pub struct FingerprintHasher {
    inner: Md5,
}

impl FingerprintHasher {
    pub fn new(size: u64) -> Self {
        let mut inner = Md5::new();
        inner.update(FP_ALGO.as_bytes());
        inner.update(&size.to_le_bytes());
        Self { inner }
    }

    /// 喂入一个采样块。调用方保证 offset 与 data 是真实读到的位置/长度。
    pub fn update_block(&mut self, offset: u64, data: &[u8]) {
        self.inner.update(&offset.to_le_bytes());
        self.inner.update(&(data.len() as u64).to_le_bytes());
        self.inner.update(data);
    }

    pub fn final_hex(self) -> String {
        self.inner.final_hex()
    }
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

    /// 采样偏移必须确定、递增、去重、不越界，且尾块一定在。
    #[test]
    fn sample_offsets_are_deterministic_and_bounded() {
        for size in [
            FP_BLOCK, FP_BLOCK + 1, 2 * 1024 * 1024, 105 * 1024 * 1024, 192 * 1024 * 1024,
        ] {
            let a = sample_offsets(size, FP_BLOCK, FP_SAMPLES);
            let b = sample_offsets(size, FP_BLOCK, FP_SAMPLES);
            assert_eq!(a, b, "同一大小必须确定性输出 size={}", size);
            assert!(!a.is_empty());
            assert!(a.len() <= FP_SAMPLES as usize + 1, "块数不得随文件大小增长");
            for w in a.windows(2) {
                assert!(w[0] < w[1], "偏移必须严格递增 size={}", size);
            }
            assert!(a.iter().all(|&o| o < size), "偏移必须落在文件内 size={}", size);
            if size > FP_BLOCK * FP_SAMPLES {
                assert_eq!(*a.last().unwrap(), size - FP_BLOCK, "尾块必含 size={}", size);
            } else {
                // 小文件按块连续覆盖全文：最后一块起点之后仍有内容。
                assert!(*a.last().unwrap() < size, "小文件最后一块必须覆盖到文件尾 size={}", size);
            }
        }
        // 空文件不读任何块（只哈希算法 + 大小）。
        assert!(sample_offsets(0, FP_BLOCK, FP_SAMPLES).is_empty());
        // 小文件只读一块（从 0 读到尾）。
        assert_eq!(sample_offsets(1, FP_BLOCK, FP_SAMPLES), vec![0]);
        assert_eq!(sample_offsets(FP_BLOCK, FP_BLOCK, FP_SAMPLES), vec![0]);
    }

    fn fp_of(size: u64, chunks: &[(u64, &[u8])]) -> String {
        let mut h = FingerprintHasher::new(size);
        for &(off, data) in chunks {
            h.update_block(off, data);
        }
        h.final_hex()
    }

    /// 内容相同 → 指纹相同；头、中、尾任一采样块变化 → 不同；大小参与 → 不同。
    #[test]
    fn fingerprint_is_content_identity() {
        let base: Vec<u8> = (0..FP_BLOCK * 2).map(|i| (i * 2654435761) as u8).collect();
        let size = base.len() as u64;
        let whole = [(0u64, base.as_slice())];
        let fp = fp_of(size, &whole);
        assert_eq!(fp, fp_of(size, &whole), "同内容必须确定性相同");
        assert_eq!(fp.len(), 32);
        assert!(fp.chars().all(|c| c.is_ascii_hexdigit()));

        for pos in [0usize, 1, FP_BLOCK as usize, base.len() - 1] {
            let mut changed = base.clone();
            changed[pos] ^= 0x80;
            assert_ne!(fp, fp_of(size, &[(0, changed.as_slice())]), "字节 {} 变化必须可区分", pos);
        }

        // 大小参与：同样的字节，声明的大小不同 → 指纹不同。
        assert_ne!(fp, fp_of(size + 1, &whole));

        // 空文件与单字节文件可区分。
        assert_ne!(fp_of(0, &[]), fp_of(1, &[(0, &[0u8])]));

        // 块的位置参与：同一段字节换偏移 → 不同。
        let data = &base[..64];
        assert_ne!(fp_of(4096, &[(0, data)]), fp_of(4096, &[(64, data)]));
    }
}
