# دیپلوی آوِل روی سرور

برای یک سرور Ubuntu 22.04 یا 24.04 با حداقل ۲ گیگ رم. هر جا `example.ir` دیدی، دامنه‌ی خودت را بگذار.

> **نسخه‌ی نمایشی یا واقعی؟** تا وقتی سرویس پیامک وصل نشده (`src/lib/sms.ts`)، سرور فقط با `DEMO_MODE="true"` بالا می‌آید:
> پیامک‌ها در لاگ چاپ می‌شوند، پرداخت آزمایشی است و گوگل سایت را ثبت نمی‌کند.

## ۱. آماده کردن سرور (یک بار)

رکورد A دامنه و `www` را روی IP سرور بگذار، بعد:

```bash
sudo apt update
sudo apt install -y git nginx postgresql certbot python3-certbot-nginx curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
node -v      # باید 20.9 یا بالاتر باشد

sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable

sudo useradd --system --create-home --shell /bin/bash avel
sudo mkdir -p /srv/avel/shared/uploads/products /srv/avel/releases
sudo chown -R avel:avel /srv/avel && sudo chmod 750 /srv/avel
```

دیتابیس. رمز را با `openssl rand -hex 24` بساز (فقط حرف و عدد، تا داخل آدرس دردسر نشود):

```bash
sudo -u postgres createuser avel --pwprompt
sudo -u postgres createdb avel --owner avel
```

## ۲. کد و تنظیمات (یک بار)

```bash
sudo -iu avel
git clone https://github.com/Studio-Tab/Avel.git /srv/avel/repo
cp /srv/avel/repo/.env.example /srv/avel/shared/.env
chmod 600 /srv/avel/shared/.env
openssl rand -hex 32      # برای JWT_SECRET
openssl rand -hex 32      # برای ADMIN_JWT_SECRET
nano /srv/avel/shared/.env
exit
```

مقدارهای `.env` برای نسخه‌ی نمایشی:

```ini
DATABASE_URL="postgresql://avel:رمز_دیتابیس@localhost:5432/avel?schema=public"
PORT=3000
NODE_ENV=production
APP_URL="https://example.ir"
TRUST_PROXY=1
JWT_SECRET="…"
ADMIN_JWT_SECRET="…"
SEED_ADMIN_USERNAME="developer"
SEED_ADMIN_PASSWORD="یک رمز قوی"
DEMO_MODE="true"
SMS_MODE="console"
PAYMENT_MODE="sandbox"
```

اگر سایت پشت Cloudflare است، `TRUST_PROXY=2`.

## ۳. سرویس، nginx و اولین انتشار (یک بار)

```bash
sudo cp /srv/avel/repo/deploy/avel.service /srv/avel/repo/deploy/avel-backup.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable avel
echo 'avel ALL=(root) NOPASSWD: /usr/bin/systemctl restart avel' | sudo tee /etc/sudoers.d/avel
sudo chmod 440 /etc/sudoers.d/avel

sudo -iu avel bash /srv/avel/repo/deploy/deploy.sh
sudo -iu avel bash -c 'cd /srv/avel/current && npm run db:seed'       # منو، میزها، ساعت کاری و حساب ادمین
sudo -iu avel bash -c 'cd /srv/avel/current && npm run db:mock'       # فقط نمایشی: ۹۰ روز داده‌ی ساختگی

sudo sed 's/example\.ir/دامنه‌ی_تو/g' /srv/avel/repo/deploy/nginx.conf | sudo tee /etc/nginx/sites-available/avel
sudo ln -s /etc/nginx/sites-available/avel /etc/nginx/sites-enabled/ && sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d example.ir -d www.example.ir --redirect

sudo systemctl enable --now avel-backup.timer
```

بعد از اولین ورود، رمز ادمین را از پنل عوض کن و خط `SEED_ADMIN_PASSWORD` را از `.env` پاک کن.

## کارهای روزمره

| کار | دستور |
| --- | --- |
| انتشار آخرین کد `main` | `sudo -iu avel bash /srv/avel/repo/deploy/deploy.sh` |
| برگشت به نسخه‌ی قبل | `sudo -iu avel bash /srv/avel/repo/deploy/deploy.sh --rollback` |
| دیدن لاگ (کد پیامک نسخه‌ی نمایشی هم اینجاست) | `sudo journalctl -u avel -f` |
| بعد از عوض کردن `.env` | `sudo systemctl restart avel` |
| بکاپ همین حالا | `sudo -iu avel bash /srv/avel/repo/deploy/backup.sh` |
| سالم است؟ | `curl https://example.ir/health` |

بکاپ هر شب ساعت ۴:۳۰ در `/srv/avel/backups` ذخیره و ۱۴ روز نگه داشته می‌شود. هر چند وقت یک بار روی کامپیوتر خودت هم کپی کن.
برگشت به نسخه‌ی قبل فقط کد را برمی‌گرداند، نه دیتابیس را؛ دستور برگرداندن بکاپ بالای `backup.sh` نوشته شده.

## اگر گیر کرد

- **`npm ci` یا دانلود Prisma روی سرور ایران باز نمی‌شود:** قبل از `deploy.sh` یک آینه تنظیم کن، مثلاً
  `npm config set registry https://registry.npmmirror.com` و
  `export PRISMA_ENGINES_MIRROR=https://registry.npmmirror.com/-/binary/prisma`.
- **۵۰۲ در مرورگر:** سرور بالا نیامده؛ دلیلش (معمولاً یک خط `.env`) فارسی در `journalctl -u avel -n 50` نوشته شده.
- **ورود می‌پرد:** سایت باید با https باز شود؛ کوکی‌ها روی http ذخیره نمی‌شوند.

## وقتی کافه واقعی شد

1. سرویس پیامک را در `src/lib/sms.ts` وصل کن و اسمش را به `SMS_PROVIDERS` در `src/config.ts` اضافه کن.
2. در `.env`: خط `DEMO_MODE` را پاک کن، `SMS_MODE` را اسم همان سرویس بگذار، `PAYMENT_MODE="live"` و `ZARINPAL_MERCHANT_ID` واقعی.
3. دیتابیس را از داده‌ی نمایشی خالی کن (دیتابیس تازه + `db:seed`).
4. سایت را در Google Search Console ثبت کن و آدرس `https://example.ir/sitemap.xml` را بده.
