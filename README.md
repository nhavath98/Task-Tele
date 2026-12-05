# TaskSync Pro

Simple task scheduler: username/password login, weekly timetable (Mon-Sun with time slots), Telegram reminders.

Stack: Node/Express (serves the page + API + Telegram bot) · Supabase (database) · Render (hosting)

## 1. Supabase (database)
1. Create a project at supabase.com.
2. SQL Editor -> New query -> paste `schema.sql` -> Run.
3. Project Settings -> API: copy the **Project URL** and the **service_role** key.

## 2. Telegram bot
1. Open Telegram, chat with **@BotFather**, send `/newbot`, follow the steps.
2. Copy the bot token it gives you.

## 3. Upload to GitHub
Create a new GitHub repo and push all these files (do NOT upload a real `.env` file).

## 4. Render
1. render.com -> New -> **Web Service** -> connect your GitHub repo.
2. Runtime: Node. Build command: `npm install`. Start command: `npm start`.
3. Environment variables:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY`
   - `JWT_SECRET` (any long random text)
   - `TELEGRAM_BOT_TOKEN`
4. Deploy. Open the Render URL, register an account, then go to **Telegram** in the sidebar and press Connect.

## Important: keep it awake
Render's free plan sleeps after ~15 minutes without visits, and a sleeping server cannot send reminders.
Fix: create a free monitor at uptimerobot.com that pings `https://YOUR-APP.onrender.com/health` every 5 minutes (or use a paid Render plan).

## Run locally
```
cp .env.example .env   # fill it in
npm install
npm start              # http://localhost:3000
```

## Notes
- Default timezone is `Asia/Phnom_Penh`. To change it for a user, edit the `timezone` column in the `users` table (e.g. `Asia/Bangkok`).
- Run only ONE instance of the server (the bot uses long polling).
