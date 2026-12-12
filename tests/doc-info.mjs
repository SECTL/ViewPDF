/**
 * doc-info.mjs —— 文档信息模块的纯逻辑执行守卫
 * 用法：node tests/doc-info.mjs
 */
import {
    collect_metadata,
    describe_permissions,
    format_pdf_date,
    format_bytes,
    PERMISSION_FLAGS,
} from '../src/modules/pdf/doc-info.js';

let pass = 0, fail = 0;
function eq(label, got, want) {
    const ok = Object.is(got, want);
    if (ok) pass++; else fail++;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + label + '   got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function ok(label, got) { eq(label, !!got, true); }

/* ── 日期 ── */
console.log('--- PDF 日期 ---');
eq('D: 前缀解析', format_pdf_date('D:20240102123456'), new Date('2024-01-02T12:34:56').toLocaleString());
eq('空返回空', format_pdf_date(''), '');
eq('非法原样', format_pdf_date('garbage'), 'garbage');

/* ── 字节 ── */
console.log('--- 字节格式化 ---');
eq('B', format_bytes(512), '512 B');
eq('KB', format_bytes(2048), '2.0 KB');
eq('MB', format_bytes(5 * 1024 * 1024), '5.0 MB');
eq('0', format_bytes(0), '—');

/* ── 权限位 ── */
console.log('--- 权限位 ---');
eq('8 项权限', PERMISSION_FLAGS.length, 8);
{
    const d = describe_permissions(4 | 16, (k, fb) => fb); // PRINT + COPY
    eq('打印允许', d[0], 'print: 是');
    eq('修改禁止', d[1], 'modify: 否');
    eq('复制允许', d[2], 'copy: 是');
}

/* ── 元数据归纳 ── */
console.log('--- 元数据归纳 ---');
{
    const g = collect_metadata({
        info: { Title: 'Hello', AUTHOR: 'Ann', PDFFormatVersion: '1.7', CreationDate: 'D:20200101000000' },
        folder: { totalPages: 12 },
        permissions: 4,
        encrypted: false,
        fileSize: 1024,
        fileMd5: 'a'.repeat(32),
        translate: (k, fb) => fb,
    });
    eq('3 组', g.length, 3);
    eq('标题', g[0].rows[0].value, 'Hello');
    eq('作者大小写不敏感', g[0].rows[1].value, 'Ann');
    eq('页数', g[0].rows[9].value, '12');
    eq('加密=否', g[1].rows[0].value, '否');
    ok('有权限行', g[1].rows.length > 1);
    eq('文件大小', g[2].rows[0].value, '1.0 KB');
    eq('md5', g[2].rows[1].value, 'a'.repeat(32));
}
{
    // URL 路径的 MD5 后台才算：必须预留行，set_field 才有目标节点可回填。
    const g = collect_metadata({ info: {}, folder: {}, translate: (k, fb) => fb, md5Pending: true });
    const md5Row = g[2].rows.find(r => r.label === 'MD5');
    ok('后台哈希待定时仍有 MD5 行', !!md5Row);
    eq('MD5 占位值', md5Row?.value, '…');
}
{
    const g = collect_metadata({ info: {}, folder: {}, translate: (k, fb) => fb });
    eq('空值用破折号', g[0].rows[0].value, '—');
    eq('只有两组（无文件信息）', g.length, 2);
    eq('加密=否', g[1].rows[0].value, '否');
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
