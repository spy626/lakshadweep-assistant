# Lakshadweep Booking Assistant (Userscript)

> **Status (v1.8.3): watcher ab khud availability refresh karta hai** — site ka results page kabhi auto-update nahi hota (code: `refetchOnWindowFocus/Mount/Reconnect` sab `false`, koi polling/websocket nahi), isliye watcher har ~15s **in-place refetch** karta hai: pencil → "Edit Your Search" → SEARCH (= site ka apna `refetchVoyages()`, koi page reload nahi → login/log safe). Fail pe 3 attempts ke baad reload fallback (auto-resume). Search → BUNK → passengers → seat → dialog checkbox → CONFIRM SEATS **aur PROCEED dono pe reject retry** → contact PROCEED (asli payment page verify) → 🛑 payment stop + hold reminders. ⚓ bubble pe live watcher status (`WL0 · #12`). Payment kabhi automate nahi hota.

IRCTC Lakshadweep portal (`https://lakshadweep.irctc.co.in`) ke liye ek personal-use userscript. Yeh **app bhi nahi, alag website bhi nahi** — ek chhota JS file hai jo Tampermonkey ke through portal ke andar hi chalta hai, isliye floating panel dikha sakta hai aur form interact kar sakta hai.

> ⚠️ **Important (honest warnings)**
> - **IRCTC/Lakshadweep ke Terms of Service automated access allow nahi kar sakte.** Isko sirf personal, slow, human-paced use ke liye rakho. Account block ka risk zero nahi hai.
> - Script **captcha, OTP, password, ya payment kabhi automate nahi karta**. Payment page pe ye hard stop karega — payment aap khud karoge.
> - Passenger aur contact details portal pe **pehle se saved** hone chahiye (jaise aapke recordings mein the). Script sirf checkbox tick karta hai, details type nahi karta.
> - Portal UI badal gaya to selectors toot sakte hain. Pehle **Dry Run** karo.

## Kya karta hai

1. Search form fill (From / To / Date)
2. **Waitlist watcher + auto refresh** — class full ho (`WL0` / `not available`) toh har 5s DOM poll; **har ~15s in-place availability refresh** (pencil → "Edit Your Search" → SEARCH = site ka `refetchVoyages()`, koi reload nahi; 3 fail pe reload fallback). Seat ya waitlist slot khulte hi 🔔 notification (system + beep + vibrate + banner) + turant booking aage. Notification booking ko kabhi block nahi karta. Session expire hone pe `/login` pe watcher ruk kar alert deta hai — reload loop kabhi nahi.
3. Class click
4. Saved passengers tick (config se, ya blank chhod do to pehla unchecked)
5. **Pehla vacant seat** select (DOM order mein, koi preference rule nahi; 1–200+ numbers support)
6. CONFIRM SEATS → reject toast (`waitlist` / `not eligible`) pe **failed seat chhod ke fresh seat pick + retry** (3 attempts)
7. Contact PROCEED → **🛑 PAYMENT pe hard stop** — red banner + 🔔 notification + hold timer ke ~4:00 aur ~1:00 pe reminder, aap manually pay karo

## Kya nahi karta

- Login automate nahi
- Captcha/OTP solve nahi
- Payment/card/UPI touch nahi
- IRCTC account create nahi
- Koi data server pe nahi bhejta (sab local browser mein)

## Install (Android — Firefox, recommended)

**Kiwi Browser band ho chuka hai (Jan 2025).** Isliye Firefox use karo.

1. **Firefox for Android** install karo (Play Store).
2. Firefox menu → **Add-ons** → **Tampermonkey** install karo.  
   (Agar Tampermonkey na dikhe to `https://addons.mozilla.org/android/addon/tampermonkey/` Firefox mein kholo.)
3. Tampermonkey khol → **Dashboard** → **Utilities / Import from file**.
4. Is folder ki file `lakshadweep-assistant.user.js` select karo → Install.
5. Firefox mein `https://lakshadweep.irctc.co.in` kholo. Bottom-right mein **⚓ bubble** dikhega — matlab script active hai.

> **Android pe file se install mushkil hai** (`/sdcard` pe write deny hota hai). Isliye ek local server se install page serve karo:
> ```
> python3 -m http.server 8088 --bind 0.0.0.0 --directory <folder>
> ```
> Phir phone Firefox mein `http://127.0.0.1:8088/install.html` kholo → ek tap mein install ho jayega. (Ye server session ke saath marta hai — chalate rehna padta hai.)

### Install (PC / laptop)

Chrome/Edge/Firefox pe Tampermonkey extension install karo, phir same `.user.js` file drag-drop/install kar do.

## Kaise use kare

1. Portal pe **manually login** karo (script login nahi karta).
2. ⚓ bubble tap karo → panel khulega.
3. Set karo:
   - **From / To** — port names jaise `Kochi`, `Minicoy`
   - **Date** — `DD/MM/YYYY`
   - **Class** — `BUNK` / `SECOND CLASS` / `FIRST CLASS`
   - **Passengers** — comma separated names (portal pe jo naam saved hain). Blank chhodo = pehla unchecked passenger tick hoga.
4. Pehle **DRY RUN ON** karke **Run now** dabao. Script sirf orange highlight karega, click nahi karega. Dekh lo sahi cheez utha raha hai.
5. Sab theek lage to DRY RUN off, **ARM** dabao. Ya booking window khulne ka wait kar rahe ho to ARM karke chhod do — class available hote hi auto chalega.
6. Payment page aate hi red **PAY NOW** banner aayega. Ab aap khud payment complete karo.

## Controls

| Control | Kaam |
|---|---|
| ARM / ARMED ✓ | Watchdog on/off. Armed = stage detect hote hi auto act karega |
| DRY RUN | Highlight only, no click |
| Run now | Ek baar turant run karo |
| Stop / **Esc** | Kill switch — turant sab ruk jata hai |
| Copy log | Panel ke log ko clipboard pe copy karo (debug ke liye mujhe bhej do) |

## Seat logic (live verified, v1.7.0)

- Seat map **SVG** hai: `<g style="cursor: ..."><rect/><text>6 U</text></g>` — button/iframe nahi.
- **Booked** = `cursor: not-allowed` + `rect fill="#ccc"` (gray) → skip.
- **Vacant** = white/teal outline → pehla wala pick hota hai (DOM order, koi preference nahi).
- **Selected** = map pe number ki jagah `✓` (teal fill) → script ise count karta hai.
- Seat tap → **"Select Passenger"** bottom sheet khulta hai (`role="dialog"`):
  `Seat No - N - BUNK` + `<input type="checkbox"> <span>Naam</span>`.
  Script **checkbox ko directly click** karta hai (span pe click se tick nahi hota).
- Assign ka success signal (koi ek): dialog band · `Seat No - -` · checkbox `disabled`.
- Passenger ki seat pehle se ho to dialog `disabled` aata hai → close karke agla seat.
- Kitne seats chahiye = jitne passengers tick hue (UI counter ya map ke `✓` se verify).
- CONFIRM SEATS enabled hone ka wait (8 sec) → click → Contact PROCEED → **🛑 payment stop**.

**Verified log (2026-12-03):**
```
seat try → 6 u (0/1)
tick dialog passenger checkbox
seat assigned ✓ · 1/1
seats ready ✓ · 1/1
clicked → CONFIRM SEATS
Stage → CONTACT
clicked → PROCEED (contact)
🛑 PAYMENT — AB AAP KHUD KARO
your seats are safe for 04:59
```

## Agar kuch kaam na kare

- **Bubble nahi dikha:** Tampermonkey mein script enabled hai? URL `lakshadweep.irctc.co.in/*` match ho raha hai? Page refresh karo.
- **Galat click:** DRY RUN se pehle check karo. Portal UI change hua to selectors update chahiye honge.
- **Seat nahi utha:** Seat label format alag ho sakta hai. Console/log dekho (`⚓` panel ke log mein last messages).
- **Payment pe nahi ruka:** Kill switch `Esc` dabao. Yeh bug hai — mujhe batao.

## Files

- `lakshadweep-assistant.user.js` — main userscript (install yahi karna hai)
- `README.md` — yeh guide

## Dev note

Yeh single-file userscript hai, koi build step nahi. Edit → `node --check lakshadweep-assistant.user.js` (syntax) → har change pe `@version` badlo (Tampermonkey update tabhi karta hai) → phone pe re-install → page reload → log bhejo.
