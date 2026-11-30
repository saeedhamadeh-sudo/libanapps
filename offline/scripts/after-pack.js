// بعد تجهيز البرنامج (قبل ملف التثبيت): نكتب أيقونة LibanApps داخل LibanApps.exe
// (electron-builder ما بيعدّل الـexe لأن signAndEditExecutable=false — فالاختصار كان ياخد أيقونة Electron)
'use strict';
const path = require('path');
const fs = require('fs');
exports.default = async function (context) {
  if (context.electronPlatformName !== 'win32') return;
  const exe = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.exe');
  const icon = path.join(__dirname, '..', 'build', 'icon.ico');
  if (!fs.existsSync(exe)) throw new Error('after-pack: exe not found: ' + exe);
  if (!fs.existsSync(icon)) throw new Error('after-pack: icon not found: ' + icon);
  const m = require('rcedit');
  const rcedit = m.rcedit || m.default || m;
  const v = context.packager.appInfo.version;
  await rcedit(exe, {
    icon,
    'file-version': v,
    'product-version': v,
    'version-string': { ProductName: 'LibanApps', FileDescription: 'LibanApps', CompanyName: 'LibanApps', OriginalFilename: 'LibanApps.exe' }
  });
  console.log('after-pack: LibanApps icon written into ' + exe);
};
