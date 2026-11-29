#!/usr/bin/env python3
"""يضمّن ثيم «دفتر» (assets/theme-daftar.css + .js) داخل صفحات الموقع — مثل ثيم أفق.
آمن للتشغيل أكثر من مرة: يستبدل النسخة القديمة بين العلامات."""
import re, sys, pathlib
PUB = pathlib.Path(__file__).resolve().parent.parent / 'public'
css = (PUB/'assets/theme-daftar.css').read_text(encoding='utf-8').strip()
js  = (PUB/'assets/theme-daftar.js').read_text(encoding='utf-8').strip()
CSS_RE = re.compile(r'\n?/\* ===== DAFTAR THEME START.*?/\* ===== DAFTAR THEME END ===== \*/', re.S)
JS_RE  = re.compile(r'\n?<script>/\* ===== DAFTAR JS START.*?/\* ===== DAFTAR JS END ===== \*/</script>', re.S)
done = []
for f in sorted(PUB.glob('*.html')):
    s = f.read_text(encoding='utf-8')
    if '/* ===== HORIZON THEME END ===== */' not in s or 'HORIZON JS END' not in s:
        continue
    s = CSS_RE.sub('', s); s = JS_RE.sub('', s)
    s = s.replace('/* ===== HORIZON THEME END ===== */', '/* ===== HORIZON THEME END ===== */\n' + css, 1)
    s = s.replace('/* ===== HORIZON JS END ===== */</script>', '/* ===== HORIZON JS END ===== */</script>\n<script>' + js + '</script>', 1)
    f.write_text(s, encoding='utf-8'); done.append(f.name)
print('embedded in', len(done), 'pages:', ', '.join(done))
