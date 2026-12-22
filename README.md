# جلسه‌ساز (نسخهٔ دسکتاپ)

برنامهٔ ویندوزی برای مدیریت جلسات، صورت‌جلسه، مصوبات و پیگیری اقدامات؛ با تقویم جلالی و رابط فارسی.

## امکانات
- مدیریت جلسات، حاضران، دستور جلسه، مصوبات و تاریخچهٔ اقدامات
- داشبورد پیگیری مصوبات با فیلتر فرد و وضعیت (از مهلت گذشته / بدون اقدام)
- تقویم و تاریخ جلالی، انواع جلسه، مخاطبین و عنوان شرکت در تنظیمات
- خروجی HTML برای ارسال، چاپ، پشتیبان JSON و ورود فایل پشتیبان/خروجی
- ذخیرهٔ محلی در `meeting-data.sqlite3` (پوشهٔ دادهٔ برنامه در `%APPDATA%`)
- نصب‌کنندهٔ ویندوز (NSIS) و بروز‌رسانی خودکار از طریق GitHub Releases

## نصب روی ویندوز
فایل `MeetingMaker-Setup-<version>.exe` را از بخش Releases مخزن گیت‌هاب اجرا کنید.
نصب به‌صورت تک‌کاربره است و نیازی به دسترسی مدیر ندارد؛ می‌توانید مسیر نصب را هم انتخاب کنید.

## اجرا در حالت توسعه
```powershell
npm install
npm start
```

## ساخت نصب‌کننده
```powershell
npm run dist
```
خروجی در پوشهٔ `release/` ساخته می‌شود:
- `MeetingMaker-Setup-<version>.exe` — نصب‌کننده
- `latest.yml` — فایل لازم برای بروز‌رسانی خودکار (باید همراه exe در Release آپلود شود)

## انتشار نسخهٔ جدید (بروز‌رسانی از گیت‌هاب)
1. نسخه را در `package.json` (فیلد `version`) بالا ببرید، مثلاً `1.0.0` → `1.0.1`.
2. یکی از دو روش زیر:
   - خودکار با گیت‌هاب: تگ نسخه را push کنید؛ گردش‌کار `.github/workflows/release.yml` نسخه را می‌سازد و در Releases منتشر می‌کند:
     ```powershell
     git tag v1.0.1
     git push origin v1.0.1
     ```
   - خودکار: یک توکن گیت‌هاب با دسترسی `repo` بسازید و اجرا کنید:
     ```powershell
     $env:GH_TOKEN="<token>"; npm run publish
     ```
     این دستور نسخه را می‌سازد و یک Release جدید در مخزن `RESA100x/meeting-desktop` با فایل‌های لازم آپلود می‌کند.
   - دستی: `npm run dist` بزنید و در گیت‌هاب یک Release با تگ `v<version>` بسازید و فایل‌های
     `MeetingMaker-Setup-<version>.exe`، `MeetingMaker-Setup-<version>.exe.blockmap` و `latest.yml` را در آن آپلود کنید.
3. نسخه‌های نصب‌شده در شروع برنامه به‌صورت خودکار Release آخرین نسخه را بررسی می‌کنند و از
   «تنظیمات ← بروز‌رسانی برنامه» می‌توانید دانلود و نصب کنید.

> نکته: در `package.json` بخش `build.publish` نام مالک و مخزن گیت‌هاب (`RESA100x/meeting-desktop`) تنظیم شده است.
> اگر مخزن را تغییر دادید، همان‌جا و در ثابت‌های `PUBLISH_OWNER` / `PUBLISH_REPO` در `src/main.ts` به‌روز کنید.

## محل داده‌ها
- پایگاه داده: `%APPDATA%\MeetingMaker\meeting-data.sqlite3` (در صورت وجود فایل قدیمی کنار exe، در اولین اجرا کپی می‌شود)
- با حذف برنامه داده‌ها پاک نمی‌شوند؛ برای پشتیبان‌گیری از «تنظیمات ← پشتیبان JSON» استفاده کنید.

## ساختار پروژه
- `src/main.ts` — فرایند اصلی Electron (پایگاه داده، پنجره، بروز‌رسانی)
- `src/preload.ts` — پل امن `window.electronAPI`
- `src/renderer/app.html` — کل رابط کاربری (تک‌فایل)
- `build/icon.ico` — آیکون برنامه
- `server/` — سرور همگام‌سازی داخلی + داشبورد مدیریتی وب (Node.js، بدون وابستگی npm)

---

## سرور داخلی (همگام‌سازی و داشبورد مدیریتی)

سرور با **Node.js LTS پرتابل** (بدون نصب) و **SQLite داخلی خود Node** اجرا می‌شود؛ هیچ `npm install` لازم ندارد و هیچ آدرس/رمز/دیتایی در ریپو نیست. تنظیمات و دیتابیس فقط روی سرور ساخته می‌شوند.

### نقش‌ها
- `admin` — مدیر سیستم: مدیریت کاربران (ساخت/غیرفعال‌سازی/تغییر رمز) + مشاهدهٔ همهٔ داده‌ها
- `manager` — مدیرعامل: فقط مشاهدهٔ داده‌ها و داشبورد جمع‌بندی (بدون تغییر)
- `user` — کاربر عادی: فقط workspace خودش را می‌بیند و ارسال می‌کند

### راه‌اندازی روی ویندوز سرور (مثلاً `D:\apps`)
1. Node پرتابل **LTS** را دانلود و در `D:\apps\node` باز کنید (فایل `node.exe` داخل همین پوشه باشد):
   `https://nodejs.org/dist/latest-v26.x/` → `node-v26.x.x-win-x64.zip`
   (نسخهٔ LTS فعلی v26 است؛ v27 فعلاً alpha/Current است و برای سرور استفاده نشود.)
2. کد سرور (پوشهٔ `server/`) را در `D:\apps\meeting` بگذارید.
3. تست Node: `D:\apps\node\node.exe -v` (باید `v26.x` باشد)
4. ساخت کاربر مدیر (رمز را خودتان وارد می‌کنید؛ به‌صورت پنهان پرسیده می‌شود):
   ```powershell
   cd D:\apps\meeting
   ..\node\node.exe server.js --set-password admin --role admin --name "مدیر سیستم"
   ..\node\node.exe server.js --set-password manager --role manager --name "مدیرعامل"
   ```
   کاربران عادی را می‌توانید با همین دستور (`--role user`) یا بعداً از داخل برنامه/API بسازید.
   مشاهدهٔ کاربران: `..\node\node.exe server.js --list-users`
5. اجرای آزمایشی: `..\node\node.exe server.js` سپس در مرورگر `http://localhost:8787/admin`
6. باز کردن پورت در فایروال (PowerShell با دسترسی Administrator):
   ```powershell
   New-NetFirewallRule -DisplayName "MeetingMaker 8787" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow
   ```
7. اجرای خودکار در استارتاپ (Task Scheduler) — یک Task با Trigger «At startup»، Action:
   Program: `D:\apps\node\node.exe` — Arguments: `server.js` — Start in: `D:\apps\meeting`
   (یا `start-server.bat` را در `D:\apps\meeting` اجرا کنید.)
8. بکاپ روزانه: یک Task دیگر که پوشهٔ `D:\apps\meeting\data` را در `D:\apps\backups\<date>` کپی کند.
9. تست از سیستم دیگر شبکه: `http://192.168.107.2:8787/admin`

### تنظیمات سرور
فایل `config.json` کنار `server.js` (در گیت نیست؛ از `config.example.json` کپی کنید):
```json
{ "port": 8787, "host": "0.0.0.0", "dbFile": "data/meeting.db", "sessionDays": 30 }
```

### API (خلاصه)
- `POST /api/auth/login` `{username, password}` → `{token, user}`
- `POST /api/auth/logout`، `GET /api/me`، `POST /api/me/password`
- `GET /api/workspace` / `PUT /api/workspace` `{revision, data, deviceName}` (با بررسی تداخل `409`)
- `GET/POST /api/admin/users`، `PATCH/DELETE /api/admin/users/:id` (فقط `admin`)
- `GET /api/admin/workspaces` (فقط `admin` و `manager`)
- `GET /api/health`، داشبورد وب: `GET /admin`

همهٔ درخواست‌های محافظت‌شده با هدر `Authorization: Bearer <token>` هستند؛ رمزها با `scrypt` هش می‌شوند و توکن نشست فقط به‌صورت هش در دیتابیس ذخیره می‌شود.
