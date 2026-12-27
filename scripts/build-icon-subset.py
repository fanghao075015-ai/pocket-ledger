#!/usr/bin/env python3
"""按源码实际用到的 fa-* 类，裁剪 Font Awesome 字体与 CSS。

用法：python3 scripts/build-icon-subset.py
产物：public/fontawesome/subset.css + webfonts/fa-*-subset.woff2
新增/更换图标后需重跑一次（类名是从 src 里扫出来的）。
"""
import re, glob, os, subprocess, sys, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FA = os.path.join(ROOT, 'public', 'fontawesome')
SRC = os.path.join(ROOT, '.fa-src', 'fontawesome')   # 原始字体缓存，不入库
CDN = 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0'

# 0. 确保原始字体在本地（首次运行自动下载）
def ensure(rel):
    dst = os.path.join(SRC, rel)
    if not os.path.exists(dst):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        urllib.request.urlretrieve(CDN + '/' + rel, dst)

for rel in ('css/all.min.css', 'webfonts/fa-solid-900.woff2', 'webfonts/fa-brands-400.woff2'):
    ensure(rel)

# 1. 扫描源码中用到的图标类
src_text = ''
for pat in ('src/**/*.tsx', 'src/**/*.ts', 'src/**/*.css'):
    for f in glob.glob(os.path.join(ROOT, pat), recursive=True):
        src_text += open(f, encoding='utf-8').read() + '\n'
used = set(re.findall(r'fa-[a-z0-9-]+', src_text))
# 动态拼接（fa-chevron-${...}）扫不到，这里补上所有分支
used |= {'fa-chevron-up', 'fa-chevron-down', 'fa-chevron-left', 'fa-chevron-right'}
used.discard('fa-')
print('used icon classes:', len(used))

css = open(os.path.join(SRC, 'css', 'all.min.css'), encoding='utf-8').read()

# 2. 逐个抓规则
rules = [(sel.strip(), body) for sel, body in re.findall(r'([^{}]+)\{([^{}]*)\}', css)]
base_rules = []   # 基础展示/字体族规则
spin_rules = []   # 旋转动画
hits = []         # 命中的图标规则
for sel_s, body in rules:
    if sel_s.startswith('@'):
        continue
    classes = set(re.findall(r'\.(fa-[a-z0-9-]+)', sel_s))
    if 'display:var(--fa-display' in body:           # .fa,.fas,.fab,... 的基础盒子规则
        base_rules.append((sel_s, body)); continue
    if 'font-family:"Font Awesome 6 Free"' in body or 'font-family:"Font Awesome 6 Brands"' in body:
        base_rules.append((sel_s, body)); continue
    if 'fa-spin' in classes:                          # .fa-spin 及其组合
        spin_rules.append((sel_s, body)); continue
    if classes & used:
        hits.append((sel_s, body))

kf = re.search(r'@keyframes fa-spin\{.*?\}\}', css)
keyframes = kf.group(0) if kf else ''

# 3. 收集字符码点
codes = set()
for _, body in hits:
    for c in re.findall(r'content:"\\([0-9a-fA-F]{4,6})"', body):
        codes.add(int(c, 16))
print('codepoints:', len(codes))

# 4. 裁剪字体（solid 与 brands 用同一组码点，避免判断图标归属出错）
def subset(src_name, out_name):
    src = os.path.join(SRC, 'webfonts', src_name)
    out = os.path.join(FA, 'webfonts', out_name)
    uni = ','.join('U+%04X' % c for c in sorted(codes))
    subprocess.run([sys.executable, '-m', 'fontTools.subset', src,
                    '--unicodes=' + uni, '--flavor=woff2',
                    '--layout-features=*', '--no-hinting', '--desubroutinize',
                    '--output-file=' + out], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return os.path.getsize(out)

s1 = subset('fa-solid-900.woff2', 'fa-solid-900-subset.woff2')
s2 = subset('fa-brands-400.woff2', 'fa-brands-400-subset.woff2')
print('solid subset %d bytes, brands subset %d bytes' % (s1, s2))

# 5. 输出精简 CSS
out = ['/* 由 scripts/build-icon-subset.py 生成，勿手改 */']
out.append('@font-face{font-family:"Font Awesome 6 Free";font-style:normal;font-weight:900;font-display:block;'
           'src:url(webfonts/fa-solid-900-subset.woff2) format("woff2")}')
out.append('@font-face{font-family:"Font Awesome 6 Brands";font-style:normal;font-weight:400;font-display:block;'
           'src:url(webfonts/fa-brands-400-subset.woff2) format("woff2")}')
if keyframes:
    out.append(keyframes)
for sel, body in base_rules:
    out.append('%s{%s}' % (sel, body))
for sel, body in spin_rules:
    out.append('%s{%s}' % (sel, body))
seen = set()
for sel, body in hits:
    if sel in seen:
        continue
    seen.add(sel)
    out.append('%s{%s}' % (sel, body))
open(os.path.join(FA, 'subset.css'), 'w', encoding='utf-8').write('\n'.join(out) + '\n')
print('subset.css %d bytes' % os.path.getsize(os.path.join(FA, 'subset.css')))
