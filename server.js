import express from "express";
import cors from "cors";
import pg from "pg";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { createServer } from "node:http";
import { Server } from "socket.io";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual, randomUUID, createHmac } from "node:crypto";
import multer from "multer";
import webpush from "web-push";

const dir=path.dirname(fileURLToPath(import.meta.url));
const app=express();
const http=createServer(app);
const io=new Server(http,{cors:{origin:true}});
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:10});
const secret=process.env.JWT_SECRET;
if(!process.env.DATABASE_URL||!secret) throw Error("DATABASE_URL and JWT_SECRET required");
app.use(cors());
app.use(express.json({limit:"30mb"}));
const mediaUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:25*1024*1024}});
const vapidPublicKey=process.env.VAPID_PUBLIC_KEY||"";
const vapidPrivateKey=process.env.VAPID_PRIVATE_KEY||"";
const pushReady=!!(vapidPublicKey&&vapidPrivateKey);
if(pushReady)webpush.setVapidDetails(process.env.VAPID_SUBJECT||"mailto:admin@exlent.app",vapidPublicKey,vapidPrivateKey);
async function sendUserPush(userId,payload){if(!pushReady)return;try{const r=await pool.query("SELECT endpoint,subscription FROM push_subscriptions WHERE user_id=$1",[String(userId)]);await Promise.all(r.rows.map(async row=>{try{await webpush.sendNotification(row.subscription,JSON.stringify(payload),{TTL:60,urgency:"high"})}catch(e){if(e.statusCode===404||e.statusCode===410)await pool.query("DELETE FROM push_subscriptions WHERE endpoint=$1",[row.endpoint]);else console.error("push delivery",e.statusCode||e.message)}}))}catch(e){console.error("push send",e.message)}}

const auth=(req,res,next)=>{
  try{req.user=jwt.verify((req.headers.authorization||"").replace(/^Bearer /,""),secret);next()}
  catch{return res.status(401).json({error:"Требуется вход"})}
};
const mediaAuth=(req,res,next)=>{try{req.user=jwt.verify(req.query.token||(req.headers.authorization||"").replace(/^Bearer /,""),secret);next()}catch{return res.status(401).json({error:"Требуется вход"})}};
const panelAuth=(req,res,next)=>{const expected=process.env.PANEL_ADMIN_KEY||"";const supplied=String(req.headers["x-panel-key"]||"");if(!expected)return res.status(503).json({error:"Панель не настроена: добавьте PANEL_ADMIN_KEY в переменные Render"});const a=Buffer.from(expected),b=Buffer.from(supplied);if(a.length!==b.length||!timingSafeEqual(a,b))return res.status(401).json({error:"Неверный ключ доступа"});next()};
const makeToken=u=>jwt.sign({id:u.id,username:u.username,displayName:u.display_name},secret,{expiresIn:"30d"});
const safeUser="id,username,display_name,avatar_url,bio,is_verified,verification_company,verification_badge,is_premium,premium_until,profile_icon,featured_channel_id";
app.get("/api/users/:id/shared-entities",auth,async(req,res)=>{
 try{
  const groups=await pool.query(`SELECT c.id,c.title,c.created_at,
   (SELECT count(*)::int FROM conversation_members cm2 WHERE cm2.conversation_id=c.id) AS member_count,
   NULL::text AS avatar_url
   FROM conversations c
   JOIN conversation_members own ON own.conversation_id=c.id AND own.user_id=$1
   JOIN conversation_members peer ON peer.conversation_id=c.id AND peer.user_id=$2
   WHERE c.is_group=true ORDER BY c.created_at DESC LIMIT 30`,[req.user.id,req.params.id]);
  const channels=await pool.query(`SELECT e.id,e.username,e.title,e.avatar_url,
   (SELECT count(*)::int FROM channel_subscriptions s2 WHERE s2.channel_id=e.id::text) AS subscriber_count
   FROM public_entities e
   WHERE e.entity_type='channel'
   AND (EXISTS(SELECT 1 FROM channel_subscriptions a WHERE a.channel_id=e.id::text AND a.user_id=$1::text) OR e.created_by::text=$1::text)
   AND (EXISTS(SELECT 1 FROM channel_subscriptions b WHERE b.channel_id=e.id::text AND b.user_id=$2::text) OR e.created_by::text=$2::text)
   ORDER BY e.title LIMIT 30`,[req.user.id,req.params.id]);
  res.json({groups:groups.rows,channels:channels.rows});
 }catch(e){console.error("shared entities",e);res.status(500).json({error:"Не удалось загрузить общие сообщества"})}
});
const chatSql=`
SELECT c.id,c.title,c.is_group,c.created_at,
 (SELECT json_build_object('id',u.id,'username',u.username,'display_name',u.display_name,'avatar_url',u.avatar_url,'bio',u.bio,'is_verified',u.is_verified,'verification_company',u.verification_company,'verification_badge',u.verification_badge,'profile_icon',u.profile_icon)
  FROM conversation_members other JOIN users u ON u.id=other.user_id
  WHERE other.conversation_id=c.id AND other.user_id<>$1 LIMIT 1) peer,
 (SELECT CASE WHEN cmx.mime_type LIKE 'audio/%' THEN '🎙 Голосовое сообщение' WHEN cmx.mime_type LIKE 'image/%' THEN '▧ Фото' WHEN cmx.mime_type LIKE 'video/%' THEN '▹ Видео' ELSE m.body END FROM messages m LEFT JOIN chat_media cmx ON cmx.id=m.media_id WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) last_message,
 (SELECT cmx.mime_type FROM messages m LEFT JOIN chat_media cmx ON cmx.id=m.media_id WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) last_message_type,
 (SELECT created_at FROM messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) last_at,
 (SELECT count(*)::int FROM messages m WHERE m.conversation_id=c.id AND m.sender_id<>$1 AND m.created_at>cm.last_read_at) unread_count
FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
WHERE cm.user_id=$1
ORDER BY last_at DESC NULLS LAST,c.created_at DESC`;

// Additive message features; safe to run on every startup.
await pool.query("ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id text");
await pool.query("ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_id text");
await pool.query("ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at timestamptz");
await pool.query("CREATE TABLE IF NOT EXISTS chat_media (id text PRIMARY KEY, conversation_id text NOT NULL, owner_id text NOT NULL, file_name text NOT NULL, mime_type text NOT NULL, file_size bigint NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())");
await pool.query(`CREATE TABLE IF NOT EXISTS chat_user_settings (
 user_id text NOT NULL, conversation_id text NOT NULL, folder text NOT NULL DEFAULT 'all',
 pinned boolean NOT NULL DEFAULT false, archived boolean NOT NULL DEFAULT false,
 muted_until timestamptz, wallpaper text NOT NULL DEFAULT 'default',
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,conversation_id)
)`);
await pool.query(`CREATE TABLE IF NOT EXISTS scheduled_messages (
 id bigserial PRIMARY KEY, conversation_id text NOT NULL, sender_id text NOT NULL,
 body text NOT NULL, send_at timestamptz NOT NULL, sent_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
)`);
await pool.query("CREATE INDEX IF NOT EXISTS scheduled_messages_due_idx ON scheduled_messages(send_at) WHERE sent_at IS NULL");
await pool.query("CREATE TABLE IF NOT EXISTS call_history (id text PRIMARY KEY, conversation_id text NOT NULL, caller_id text NOT NULL, callee_id text NOT NULL, video boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'ringing', created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, ended_at timestamptz)");
await pool.query("CREATE INDEX IF NOT EXISTS call_history_users_idx ON call_history(caller_id,callee_id,created_at DESC)");
await pool.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint text PRIMARY KEY, user_id text NOT NULL, subscription jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
await pool.query("CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id)");

await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_company text");
await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen timestamptz NOT NULL DEFAULT now()");
await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_settings jsonb NOT NULL DEFAULT '{\"lastSeen\":\"everyone\",\"readReceipts\":true}'::jsonb");
await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_badge text");
await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS is_premium boolean NOT NULL DEFAULT false");
await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS premium_until timestamptz");
await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_icon text");
await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS featured_channel_id text");

await pool.query(`CREATE TABLE IF NOT EXISTS public_entities (
 id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
 entity_type text NOT NULL CHECK(entity_type IN ('group','channel')),
 username text NOT NULL UNIQUE,
 title text NOT NULL,
 description text NOT NULL DEFAULT '',
 avatar_url text,
 created_by text NOT NULL,
 is_verified boolean NOT NULL DEFAULT false,
 verification_company text,
 verification_badge text,
 created_at timestamptz NOT NULL DEFAULT now()
)`);
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS avatar_url text");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS is_verified boolean NOT NULL DEFAULT false");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS verification_company text");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS verification_badge text");
await pool.query(`CREATE TABLE IF NOT EXISTS channel_posts (
 id bigserial PRIMARY KEY,
 channel_id text NOT NULL,
 author_id text NOT NULL,
 body text NOT NULL DEFAULT '',
 media_data text,
 created_at timestamptz NOT NULL DEFAULT now()
)`);
await pool.query("ALTER TABLE channel_posts ADD COLUMN IF NOT EXISTS reply_to_id bigint");
await pool.query("ALTER TABLE channel_posts ADD COLUMN IF NOT EXISTS edited_at timestamptz");
await pool.query(`CREATE TABLE IF NOT EXISTS channel_post_reactions (
 post_id bigint NOT NULL REFERENCES channel_posts(id) ON DELETE CASCADE,
 user_id text NOT NULL,
 emoji text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(post_id,user_id,emoji)
)`);
await pool.query(`CREATE TABLE IF NOT EXISTS channel_subscriptions (
 channel_id text NOT NULL,
 user_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(channel_id,user_id)
)`);
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS is_public boolean NOT NULL DEFAULT true");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS invite_code text");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS reactions_enabled boolean NOT NULL DEFAULT true");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS signatures_enabled boolean NOT NULL DEFAULT false");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS protect_content boolean NOT NULL DEFAULT false");
await pool.query("ALTER TABLE public_entities ADD COLUMN IF NOT EXISTS discussion_enabled boolean NOT NULL DEFAULT false");
await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS public_entities_invite_code_unique ON public_entities(invite_code) WHERE invite_code IS NOT NULL");
await pool.query(`CREATE TABLE IF NOT EXISTS channel_admins (
 channel_id text NOT NULL,
 user_id text NOT NULL,
 permissions jsonb NOT NULL DEFAULT '{"post_messages":true,"delete_messages":false,"edit_messages":false,"add_admins":false}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(channel_id,user_id)
)`);

await pool.query(`CREATE TABLE IF NOT EXISTS message_reactions (
 message_id text NOT NULL,
 user_id text NOT NULL,
 emoji text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(message_id,user_id,emoji)
)`);

app.get("/api/push/config",auth,(req,res)=>res.json({enabled:pushReady,publicKey:pushReady?vapidPublicKey:null}));
app.post("/api/push/subscribe",auth,async(req,res)=>{try{if(!pushReady)return res.status(503).json({error:"Push не настроен на сервере"});const sub=req.body.subscription;if(!sub?.endpoint||!sub?.keys?.p256dh||!sub?.keys?.auth)return res.status(400).json({error:"Некорректная подписка"});await pool.query("INSERT INTO push_subscriptions(endpoint,user_id,subscription,updated_at) VALUES($1,$2,$3::jsonb,now()) ON CONFLICT(endpoint) DO UPDATE SET user_id=EXCLUDED.user_id,subscription=EXCLUDED.subscription,updated_at=now()",[sub.endpoint,req.user.id,JSON.stringify(sub)]);res.json({ok:true})}catch(e){console.error("push subscribe",e);res.status(500).json({error:"Не удалось включить push"})}});
app.delete("/api/push/subscribe",auth,async(req,res)=>{try{if(req.body?.endpoint)await pool.query("DELETE FROM push_subscriptions WHERE endpoint=$1 AND user_id=$2",[req.body.endpoint,req.user.id]);else await pool.query("DELETE FROM push_subscriptions WHERE user_id=$1",[req.user.id]);res.json({ok:true})}catch(e){res.status(500).json({error:"Не удалось отключить push"})}});
app.get("/api/health",async(req,res)=>{try{await pool.query("SELECT 1");res.json({ok:true,app:"exlent."})}catch{res.status(503).json({ok:false})}});
app.post("/api/auth/register",async(req,res)=>{
 try{
  const username=String(req.body.username||"").trim().toLowerCase().replace(/^@/,"");
  const name=String(req.body.displayName||username).trim();
  const password=String(req.body.password||"");
  if(!/^[a-z0-9_]{3,32}$/.test(username)||!name||name.length>64||password.length<8)return res.status(400).json({error:"Проверь username, имя и пароль (от 8 символов)"});
  const hash=await bcrypt.hash(password,12);
  const r=await pool.query("INSERT INTO users(username,display_name,password_hash) VALUES($1,$2,$3) RETURNING "+safeUser,[username,name,hash]);
  res.status(201).json({token:makeToken(r.rows[0]),user:r.rows[0]});
 }catch(e){res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"Username уже занят":"Ошибка регистрации"})}
});
app.post("/api/auth/login",async(req,res)=>{
 try{
  const username=String(req.body.username||"").trim().toLowerCase().replace(/^@/,"");
  const r=await pool.query("SELECT * FROM users WHERE lower(username)=lower($1)",[username]);
  if(!r.rows[0]||!await bcrypt.compare(String(req.body.password||""),r.rows[0].password_hash))return res.status(401).json({error:"Неверный username или пароль"});
  res.json({token:makeToken(r.rows[0]),user:r.rows[0]});
 }catch{res.status(500).json({error:"Ошибка входа"})}
});
app.get("/api/me",auth,async(req,res)=>{const r=await pool.query("SELECT "+safeUser+",privacy_settings,last_seen FROM users WHERE id=$1",[req.user.id]);res.json(r.rows[0]||null)});
app.patch("/api/me/featured-channel",auth,async(req,res)=>{
 try{
  const channelId=req.body.channelId==null||req.body.channelId===""?null:String(req.body.channelId);
  if(channelId){
   const allowed=await pool.query("SELECT e.id FROM public_entities e WHERE e.id::text=$1 AND e.entity_type=$3 AND e.is_public=true AND e.created_by::text=$2::text",[channelId,req.user.id,"channel"]);
   if(!allowed.rowCount)return res.status(400).json({error:"В профиль можно добавить только публичный канал, который ты создал"});
  }
  await pool.query("UPDATE users SET featured_channel_id=$1 WHERE id=$2",[channelId,req.user.id]);
  const r=await pool.query("SELECT u.featured_channel_id,(SELECT json_build_object('id',e.id,'username',e.username,'title',e.title,'avatar_url',e.avatar_url,'is_verified',e.is_verified) FROM public_entities e WHERE e.id::text=u.featured_channel_id::text AND e.entity_type='channel' AND e.is_public=true) AS featured_channel FROM users u WHERE u.id=$1",[req.user.id]);
  res.json(r.rows[0]||{featured_channel_id:null,featured_channel:null});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось обновить канал профиля"})}
});
app.get("/api/me/privacy",auth,async(req,res)=>{const r=await pool.query("SELECT privacy_settings FROM users WHERE id=$1",[req.user.id]);res.json(r.rows[0]?.privacy_settings||{lastSeen:"everyone",readReceipts:true})});
app.patch("/api/me/privacy",auth,async(req,res)=>{const lastSeen=["everyone","nobody"].includes(req.body.lastSeen)?req.body.lastSeen:"everyone";const readReceipts=req.body.readReceipts!==false;const settings={lastSeen,readReceipts};await pool.query("UPDATE users SET privacy_settings=$1::jsonb WHERE id=$2",[JSON.stringify(settings),req.user.id]);publishPresence(req.user.id,!!presence.get(req.user.id)?.size);res.json(settings)});
app.get("/api/users/:id/status",auth,async(req,res)=>{try{const r=await pool.query("SELECT id,last_seen,privacy_settings FROM users WHERE id::text=$1",[req.params.id]);if(!r.rowCount)return res.sendStatus(404);const row=r.rows[0],visible=req.user.id===row.id||row.privacy_settings?.lastSeen!=="nobody";const online=visible&&!!(presence.get(row.id)?.size);res.json({online,last_seen:visible?row.last_seen:null,hidden:!visible})}catch(e){res.status(500).json({error:"Не удалось получить статус"})}});
app.patch("/api/me",auth,async(req,res)=>{
 try{
  const username=String(req.body.username||"").trim().toLowerCase().replace(/^@/,"");
  const displayName=String(req.body.displayName||"").trim();
  const bio=String(req.body.bio||"").trim();
  const avatar=req.body.avatarUrl===null?null:String(req.body.avatarUrl||"");
  const allowedIcons=["invisible","verified","verillia","android_crown","vip_star","technomancer_card","team_icon","new_user","mail_online","mail_offline","wolf","griffin","phoenix","unicorn","kraken","minotaur","golem","fairy","centaur","knight","archer","mage","rogue","paladin","necromancer","priestess","berserker","cyborg","ai_core","astronaut","starship_pilot","android","alien","technomancer","mecha","zeus","odin","anubis","bastet","athena","loki","thor","ganesha","king","queen","prince","princess","wizard","warlock","oracle","sorceress","sorcerer","premium_crown","royal_staff","magic_orb","ancient_tome","treasure_chest","guild_crest","d20_die","character_sheet"];
  const profileIcon=req.body.profileIcon===null?null:String(req.body.profileIcon||"");
  const account=await pool.query("SELECT is_premium,premium_until FROM users WHERE id=$1",[req.user.id]);const premium=!!account.rows[0]?.is_premium&&(!account.rows[0]?.premium_until||new Date(account.rows[0].premium_until)>new Date());if(profileIcon&&!premium)return res.status(403).json({error:"Значки профиля доступны с Exlent Premium"});
  if(profileIcon&&!allowedIcons.includes(profileIcon))return res.status(400).json({error:"Неизвестный значок профиля"});
  if(!/^[a-z0-9_]{3,32}$/.test(username)||!displayName||displayName.length>64||bio.length>500)return res.status(400).json({error:"Проверь имя, username и описание (до 500 символов)"});
  if(avatar&&(!/^data:image\/(png|jpeg|webp|gif);base64,/.test(avatar)||avatar.length>2800000))return res.status(400).json({error:"Фото должно быть PNG, JPG, WEBP или GIF до 2 МБ"});
  const r=await pool.query("UPDATE users SET username=$1,display_name=$2,bio=$3,avatar_url=$4,profile_icon=$5 WHERE id=$6 RETURNING "+safeUser,[username,displayName,bio,avatar,profileIcon,req.user.id]);
  io.emit("profile:updated",r.rows[0]);
  res.json(r.rows[0]);
 }catch(e){res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"Этот username уже занят":"Не удалось сохранить профиль"})}
});
app.get("/api/resolve/:username",auth,async(req,res)=>{
 const username=String(req.params.username||"").trim().replace(/^@/,"").toLowerCase();
 if(!/^[a-z0-9_]{3,32}$/.test(username))return res.status(400).json({error:"Некорректная ссылка"});
 try{
  const u=await pool.query(`SELECT u.id,'user' AS entity_type,u.username,u.display_name AS title,u.bio AS description,u.avatar_url,u.created_at,u.is_verified,u.verification_company,u.verification_badge,u.is_premium,u.premium_until,u.profile_icon,u.featured_channel_id,
 (SELECT json_build_object('id',fc.id,'username',fc.username,'title',fc.title,'avatar_url',fc.avatar_url,'is_verified',fc.is_verified) FROM public_entities fc WHERE fc.id::text=u.featured_channel_id::text AND fc.entity_type='channel' AND fc.is_public=true) AS featured_channel
 FROM users u WHERE lower(u.username)=lower($1)`,[username]);
  if(u.rows[0])return res.json(u.rows[0]);
  const e=await pool.query("SELECT id,entity_type,username,title,description,avatar_url,created_at,is_verified,verification_company,verification_badge FROM public_entities WHERE lower(username)=lower($1) AND (entity_type<>'channel' OR is_public=true OR created_by::text=$2::text OR EXISTS(SELECT 1 FROM channel_subscriptions s WHERE s.channel_id=public_entities.id::text AND s.user_id=$2::text))",[username,req.user.id]);
  if(e.rows[0])return res.json(e.rows[0]);
  res.status(404).json({error:"Такого пользователя, группы или канала нет в exlent."});
 }catch(e){console.error(e);res.status(500).json({error:"Ошибка поиска"})}
});
app.post("/api/entities",auth,async(req,res)=>{
 const type=req.body.type==="channel"?"channel":"group";
 const username=String(req.body.username||"").trim().toLowerCase().replace(/^@/,"");
 const title=String(req.body.title||"").trim(),description=String(req.body.description||"").trim(),avatar=req.body.avatarUrl==null?null:String(req.body.avatarUrl);
 if(!/^[a-z0-9_]{3,32}$/.test(username)||!title||title.length>80||description.length>500)return res.status(400).json({error:"Проверь название, username и описание"});
 if(avatar&&(!/^data:image\/(png|jpeg|webp|gif);base64,/.test(avatar)||avatar.length>2800000))return res.status(400).json({error:"Аватар должен быть изображением до 2 МБ"});
 try{
  const r=await pool.query("INSERT INTO public_entities(entity_type,username,title,description,avatar_url,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,entity_type,username,title,description,avatar_url,is_verified,verification_company,verification_badge",[type,username,title,description,avatar,req.user.id]);
  res.status(201).json(r.rows[0]);
 }catch(e){res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"Этот username уже занят":"Не удалось создать страницу"})}
});


app.get("/api/channels/:id",auth,async(req,res)=>{
 try{
  const c=await pool.query(`SELECT e.id,e.username,e.title,e.description,e.avatar_url,e.created_at,e.is_verified,e.verification_company,e.verification_badge,e.created_by,
   e.is_public,e.invite_code,e.reactions_enabled,e.signatures_enabled,e.protect_content,e.discussion_enabled,
   (SELECT count(*)::int FROM channel_subscriptions s WHERE s.channel_id=e.id::text) AS subscriber_count,
   (SELECT count(*)::int FROM channel_posts p WHERE p.channel_id=e.id::text) AS post_count,
   EXISTS(SELECT 1 FROM channel_subscriptions s WHERE s.channel_id=e.id::text AND s.user_id=$2::text) AS subscribed,
   (e.created_by::text=$2::text) AS is_owner,
   EXISTS(SELECT 1 FROM channel_admins a WHERE a.channel_id=e.id::text AND a.user_id=$2::text) AS is_admin,
   COALESCE((SELECT a.permissions FROM channel_admins a WHERE a.channel_id=e.id::text AND a.user_id=$2::text),'{}'::jsonb) AS admin_permissions
   FROM public_entities e WHERE e.id::text=$1::text AND e.entity_type='channel'`,[req.params.id,req.user.id]);
  if(!c.rowCount)return res.status(404).json({error:"Канал не найден"});
  if(!c.rows[0].is_public&&!c.rows[0].is_owner&&!c.rows[0].subscribed&&!c.rows[0].is_admin)return res.status(404).json({error:"Это приватный канал"});
  const posts=await pool.query(`SELECT p.id,p.author_id,p.body,p.media_data,p.created_at,p.edited_at,p.reply_to_id,u.username,u.display_name,u.avatar_url,
   CASE WHEN parent.id IS NULL THEN NULL ELSE json_build_object('id',parent.id,'body',parent.body,'author_id',parent.author_id) END AS reply_to,
   COALESCE((SELECT json_agg(json_build_object('emoji',x.emoji,'count',x.cnt,'mine',x.mine)) FROM
    (SELECT emoji,count(*)::int AS cnt,bool_or(user_id=$2::text) AS mine FROM channel_post_reactions WHERE post_id=p.id GROUP BY emoji) x),'[]'::json) AS reactions
   FROM channel_posts p JOIN users u ON u.id::text=p.author_id
   LEFT JOIN channel_posts parent ON parent.id=p.reply_to_id AND parent.channel_id=p.channel_id
   WHERE p.channel_id=$1 ORDER BY p.created_at DESC LIMIT 100`,[req.params.id,req.user.id]);
  const subscribers=await pool.query("SELECT u.id::text AS id,u.username,u.display_name,u.avatar_url,u.is_verified,u.verification_badge FROM channel_subscriptions s JOIN users u ON u.id::text=s.user_id WHERE s.channel_id=$1 ORDER BY s.created_at DESC LIMIT 50",[req.params.id]);
  const admins=await pool.query("SELECT u.id::text AS id,u.username,u.display_name,u.avatar_url,a.permissions,a.created_at FROM channel_admins a JOIN users u ON u.id::text=a.user_id WHERE a.channel_id=$1 ORDER BY a.created_at",[req.params.id]);
  res.json({...c.rows[0],posts:posts.rows,subscribers:subscribers.rows,admins:admins.rows});
 }catch(e){console.error("channel detail",e);res.status(500).json({error:"Не удалось загрузить канал"})}
});
app.get("/api/me/channels",auth,async(req,res)=>{
 try{
  const r=await pool.query(`SELECT e.id,e.entity_type,e.username,e.title,e.description,e.avatar_url,e.is_public,e.is_verified,e.verification_company,e.verification_badge,e.created_at,
   (e.created_by::text=$1::text) AS is_owner,
   EXISTS(SELECT 1 FROM channel_subscriptions s WHERE s.channel_id=e.id::text AND s.user_id=$1::text) AS subscribed,
   (SELECT count(*)::int FROM channel_subscriptions s WHERE s.channel_id=e.id::text) AS subscriber_count,
   (SELECT count(*)::int FROM channel_posts p WHERE p.channel_id=e.id::text) AS post_count,
   (SELECT COALESCE(NULLIF(p.body,''),CASE WHEN p.media_data IS NOT NULL THEN 'Фото' ELSE 'Публикация' END) FROM channel_posts p WHERE p.channel_id=e.id::text ORDER BY p.created_at DESC LIMIT 1) AS last_message,
   (SELECT p.created_at FROM channel_posts p WHERE p.channel_id=e.id::text ORDER BY p.created_at DESC LIMIT 1) AS last_at
   FROM public_entities e WHERE e.entity_type='channel' AND (e.created_by::text=$1::text OR EXISTS(SELECT 1 FROM channel_subscriptions s WHERE s.channel_id=e.id::text AND s.user_id=$1::text))
   ORDER BY COALESCE((SELECT max(p.created_at) FROM channel_posts p WHERE p.channel_id=e.id::text),e.created_at) DESC`,[req.user.id]);
  res.json(r.rows);
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось загрузить каналы профиля"})}
});
app.post("/api/channels/:id/follow",auth,async(req,res)=>{
 try{
  const c=await pool.query("SELECT id,created_by,is_public FROM public_entities WHERE id::text=$1::text AND entity_type='channel'",[req.params.id]);
  if(!c.rowCount)return res.status(404).json({error:"Канал не найден"});
  const exists=await pool.query("SELECT 1 FROM channel_subscriptions WHERE channel_id=$1 AND user_id=$2::text",[req.params.id,req.user.id]);
  if(!c.rows[0].is_public&&!exists.rowCount&&c.rows[0].created_by.toString()!==String(req.user.id))return res.status(403).json({error:"Вступить в приватный канал можно по приглашению"});
  if(exists.rowCount)await pool.query("DELETE FROM channel_subscriptions WHERE channel_id=$1 AND user_id=$2::text",[req.params.id,req.user.id]);
  else await pool.query("INSERT INTO channel_subscriptions(channel_id,user_id) VALUES($1,$2::text) ON CONFLICT DO NOTHING",[req.params.id,req.user.id]);
  const count=await pool.query("SELECT count(*)::int AS n FROM channel_subscriptions WHERE channel_id=$1",[req.params.id]);
  res.json({subscribed:!exists.rowCount,subscriber_count:count.rows[0].n});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось обновить подписку"})}
});
app.post("/api/channels/:id/posts",auth,async(req,res)=>{
 const body=String(req.body.body||"").trim();
 const media= req.body.mediaData==null?null:String(req.body.mediaData);
 if((!body&&!media)||body.length>10000)return res.status(400).json({error:"Добавь текст или медиа (до 10000 символов)"});
 if(media&&(!/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i.test(media)||media.length>(/^data:image\//i.test(media)?2800000:28000000)))return res.status(413).json({error:"Фото до 2 МБ, остальные файлы до 20 МБ"});
 const replyToId=req.body.replyToId?Number(req.body.replyToId):null;
 if(replyToId!==null&&(!Number.isSafeInteger(replyToId)||replyToId<1))return res.status(400).json({error:"Некорректный ответ на публикацию"});
 try{
  const c=await pool.query(`SELECT e.id,(e.created_by::text=$2::text) AS is_owner,e.discussion_enabled,
   COALESCE((SELECT (a.permissions->>'post_messages')::boolean FROM channel_admins a WHERE a.channel_id=e.id::text AND a.user_id=$2::text),false) AS can_post,
   EXISTS(SELECT 1 FROM channel_subscriptions s WHERE s.channel_id=e.id::text AND s.user_id=$2::text) AS subscribed
   FROM public_entities e WHERE e.id::text=$1::text AND e.entity_type='channel'`,[req.params.id,req.user.id]);
  if(!c.rowCount)return res.status(404).json({error:"Канал не найден"});
  const canReply=replyToId!==null&&c.rows[0].discussion_enabled&&c.rows[0].subscribed;
  if(!c.rows[0].is_owner&&!c.rows[0].can_post&&!canReply)return res.status(403).json({error:"Недостаточно прав для публикации или обсуждения"});

  let replyTo=null;
  if(replyToId!==null){const parent=await pool.query("SELECT id,body,author_id FROM channel_posts WHERE id=$1 AND channel_id=$2",[replyToId,req.params.id]);if(!parent.rowCount)return res.status(400).json({error:"Публикация для ответа не найдена"});replyTo=parent.rows[0]}
  const p=await pool.query("INSERT INTO channel_posts(channel_id,author_id,body,media_data,reply_to_id) VALUES($1,$2::text,$3,$4,$5) RETURNING id,author_id,body,media_data,created_at,edited_at,reply_to_id",[req.params.id,req.user.id,body,media,replyToId]);
  const u=await pool.query("SELECT username,display_name,avatar_url FROM users WHERE id=$1",[req.user.id]);
  res.status(201).json({...p.rows[0],...u.rows[0],reply_to:replyTo,reactions:[]});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось опубликовать запись"})}
});
app.post("/api/channels/:id/posts/:postId/reactions",auth,async(req,res)=>{
 const emoji=String(req.body.emoji||"").trim();
 if(!["👍","❤️","🔥","😂","😮","😢","👏","🎉"].includes(emoji))return res.status(400).json({error:"Недопустимая реакция"});
 try{
  const access=await pool.query(`SELECT e.reactions_enabled,e.is_public,(e.created_by::text=$2::text) AS is_owner,
   EXISTS(SELECT 1 FROM channel_subscriptions s WHERE s.channel_id=e.id::text AND s.user_id=$2::text) AS subscribed,
   EXISTS(SELECT 1 FROM channel_admins a WHERE a.channel_id=e.id::text AND a.user_id=$2::text) AS is_admin
   FROM public_entities e WHERE e.id::text=$1::text AND e.entity_type='channel'`,[req.params.id,req.user.id]);
  if(!access.rowCount||(!access.rows[0].is_public&&!access.rows[0].is_owner&&!access.rows[0].subscribed&&!access.rows[0].is_admin))return res.status(404).json({error:"Канал не найден"});
  if(!access.rows[0].reactions_enabled)return res.status(403).json({error:"Реакции отключены владельцем канала"});
  const post=await pool.query("SELECT id FROM channel_posts WHERE id=$1 AND channel_id=$2",[req.params.postId,req.params.id]);
  if(!post.rowCount)return res.status(404).json({error:"Публикация не найдена"});
  const prior=await pool.query("SELECT 1 FROM channel_post_reactions WHERE post_id=$1 AND user_id=$2::text AND emoji=$3",[req.params.postId,req.user.id,emoji]);
  if(prior.rowCount)await pool.query("DELETE FROM channel_post_reactions WHERE post_id=$1 AND user_id=$2::text AND emoji=$3",[req.params.postId,req.user.id,emoji]);
  else await pool.query("INSERT INTO channel_post_reactions(post_id,user_id,emoji) VALUES($1,$2::text,$3) ON CONFLICT DO NOTHING",[req.params.postId,req.user.id,emoji]);
  const reactions=(await pool.query("SELECT emoji,count(*)::int AS count,bool_or(user_id=$2::text) AS mine FROM channel_post_reactions WHERE post_id=$1 GROUP BY emoji",[req.params.postId,req.user.id])).rows;
  res.json({reactions});
 }catch(e){console.error("channel post reaction",e);res.status(500).json({error:"Не удалось сохранить реакцию"})}
});
app.patch("/api/channels/:id/posts/:postId",auth,async(req,res)=>{
 const body=String(req.body.body||"").trim();
 if(!body||body.length>10000)return res.status(400).json({error:"Публикация не должна быть пустой или длиннее 10000 символов"});
 try{
  const access=await pool.query(`SELECT (e.created_by::text=$2::text) AS is_owner,
   COALESCE((SELECT (a.permissions->>'edit_messages')::boolean FROM channel_admins a WHERE a.channel_id=e.id::text AND a.user_id=$2::text),false) AS can_edit
   FROM public_entities e WHERE e.id::text=$1::text AND e.entity_type='channel'`,[req.params.id,req.user.id]);
  if(!access.rowCount||(!access.rows[0].is_owner&&!access.rows[0].can_edit))return res.status(403).json({error:"Недостаточно прав для изменения публикации"});
  const updated=await pool.query("UPDATE channel_posts SET body=$1,edited_at=now() WHERE id=$2 AND channel_id=$3 RETURNING id,body,media_data,created_at,edited_at",[body,req.params.postId,req.params.id]);
  if(!updated.rowCount)return res.status(404).json({error:"Публикация не найдена"});
  res.json(updated.rows[0]);
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось изменить публикацию"})}
});
app.delete("/api/channels/:id/posts/:postId",auth,async(req,res)=>{
 try{
  const r=await pool.query(`DELETE FROM channel_posts p USING public_entities e
   WHERE p.id=$1 AND p.channel_id=e.id::text AND e.id::text=$2::text
   AND (e.created_by::text=$3::text OR EXISTS(SELECT 1 FROM channel_admins a WHERE a.channel_id=e.id::text AND a.user_id=$3::text AND COALESCE((a.permissions->>'delete_messages')::boolean,false)))
   RETURNING p.id`,[req.params.postId,req.params.id,req.user.id]);
  if(!r.rowCount)return res.status(404).json({error:"Запись не найдена или недостаточно прав"});
  res.json({ok:true});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось удалить публикацию"})}
});
app.patch("/api/channels/:id",auth,async(req,res)=>{
 try{
  const current=await pool.query("SELECT * FROM public_entities WHERE id::text=$1::text AND entity_type='channel' AND created_by::text=$2::text",[req.params.id,req.user.id]);
  if(!current.rowCount)return res.status(404).json({error:"Канал не найден или нет прав"});
  const old=current.rows[0];
  const title=req.body.title===undefined?old.title:String(req.body.title||"").trim();
  const description=req.body.description===undefined?old.description:String(req.body.description||"").trim();
  const username=req.body.username===undefined?old.username:String(req.body.username||"").trim().toLowerCase().replace(/^@/,"");
  const avatar=req.body.avatarUrl===undefined?old.avatar_url:(req.body.avatarUrl===null?null:String(req.body.avatarUrl));
  if(!title||title.length>80||description.length>500||! /^[a-z0-9_]{3,32}$/.test(username))return res.status(400).json({error:"Проверь название, username и описание"});
  if(avatar&&(!/^data:image\/(png|jpeg|webp|gif);base64,/.test(avatar)||avatar.length>2800000))return res.status(400).json({error:"Аватар должен быть изображением до 2 МБ"});
  const isPublic=req.body.isPublic===undefined?old.is_public:req.body.isPublic===true;
  const reactions=req.body.reactionsEnabled===undefined?old.reactions_enabled:req.body.reactionsEnabled===true;
  const signatures=req.body.signaturesEnabled===undefined?old.signatures_enabled:req.body.signaturesEnabled===true;
  const protect=req.body.protectContent===undefined?old.protect_content:req.body.protectContent===true;
  const discussion=req.body.discussionEnabled===undefined?old.discussion_enabled:req.body.discussionEnabled===true;
  const inviteCode=isPublic?old.invite_code:(old.invite_code||randomUUID().replace(/-/g,"").slice(0,18));
  const r=await pool.query(`UPDATE public_entities SET username=$1,title=$2,description=$3,avatar_url=$4,is_public=$5,
   reactions_enabled=$6,signatures_enabled=$7,protect_content=$8,discussion_enabled=$9,invite_code=$10
   WHERE id::text=$11::text AND entity_type='channel' AND created_by::text=$12::text
   RETURNING id,entity_type,username,title,description,avatar_url,is_verified,verification_company,verification_badge,is_public,invite_code,reactions_enabled,signatures_enabled,protect_content,discussion_enabled`,
   [username,title,description,avatar,isPublic,reactions,signatures,protect,discussion,inviteCode,req.params.id,req.user.id]);
  res.json(r.rows[0]);
 }catch(e){console.error(e);res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"Этот username уже занят":"Не удалось сохранить канал"})}
});
app.post("/api/channels/:id/admins",auth,async(req,res)=>{
 const username=String(req.body.username||"").trim().replace(/^@/,"").toLowerCase();
 const input=req.body.permissions||{};
 const permissions={post_messages:input.post_messages===true,delete_messages:input.delete_messages===true,edit_messages:input.edit_messages===true,add_admins:input.add_admins===true};
 if(!/^[a-z0-9_]{3,32}$/.test(username))return res.status(400).json({error:"Укажи корректный username"});
 try{
  const owner=await pool.query("SELECT id FROM public_entities WHERE id::text=$1::text AND entity_type='channel' AND created_by::text=$2::text",[req.params.id,req.user.id]);
  if(!owner.rowCount)return res.status(403).json({error:"Только владелец может управлять администраторами"});
  const person=await pool.query("SELECT id,username,display_name,avatar_url FROM users WHERE lower(username)=lower($1)",[username]);
  if(!person.rowCount)return res.status(404).json({error:"Пользователь не найден"});
  if(String(person.rows[0].id)===String(req.user.id))return res.status(400).json({error:"Владелец уже имеет все права"});
  const saved=await pool.query(`INSERT INTO channel_admins(channel_id,user_id,permissions) VALUES($1,$2::text,$3::jsonb)
   ON CONFLICT(channel_id,user_id) DO UPDATE SET permissions=EXCLUDED.permissions RETURNING permissions,created_at`,
   [req.params.id,person.rows[0].id,JSON.stringify(permissions)]);
  res.status(201).json({...person.rows[0],id:String(person.rows[0].id),permissions:saved.rows[0].permissions,created_at:saved.rows[0].created_at});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось добавить администратора"})}
});
app.patch("/api/channels/:id/admins/:userId",auth,async(req,res)=>{
 const input=req.body.permissions||{};
 const permissions={post_messages:input.post_messages===true,delete_messages:input.delete_messages===true,edit_messages:input.edit_messages===true,add_admins:input.add_admins===true};
 try{
  const owner=await pool.query("SELECT 1 FROM public_entities WHERE id::text=$1::text AND entity_type='channel' AND created_by::text=$2::text",[req.params.id,req.user.id]);
  if(!owner.rowCount)return res.status(403).json({error:"Недостаточно прав"});
  const saved=await pool.query("UPDATE channel_admins SET permissions=$1::jsonb WHERE channel_id=$2 AND user_id=$3::text RETURNING permissions",[JSON.stringify(permissions),req.params.id,req.params.userId]);
  if(!saved.rowCount)return res.status(404).json({error:"Администратор не найден"});
  res.json({permissions:saved.rows[0].permissions});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось обновить права"})}
});
app.delete("/api/channels/:id/admins/:userId",auth,async(req,res)=>{
 try{
  const owner=await pool.query("SELECT 1 FROM public_entities WHERE id::text=$1::text AND entity_type='channel' AND created_by::text=$2::text",[req.params.id,req.user.id]);
  if(!owner.rowCount)return res.status(403).json({error:"Недостаточно прав"});
  await pool.query("DELETE FROM channel_admins WHERE channel_id=$1 AND user_id=$2::text",[req.params.id,req.params.userId]);
  res.json({ok:true});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось удалить администратора"})}
});
app.delete("/api/channels/:id/subscribers/:userId",auth,async(req,res)=>{
 try{
  const owner=await pool.query("SELECT 1 FROM public_entities WHERE id::text=$1::text AND entity_type='channel' AND created_by::text=$2::text",[req.params.id,req.user.id]);
  if(!owner.rowCount)return res.status(403).json({error:"Недостаточно прав"});
  const removed=await pool.query("DELETE FROM channel_subscriptions WHERE channel_id=$1 AND user_id=$2::text RETURNING user_id",[req.params.id,req.params.userId]);
  const count=await pool.query("SELECT count(*)::int AS n FROM channel_subscriptions WHERE channel_id=$1",[req.params.id]);
  res.json({ok:true,removed:!!removed.rowCount,subscriber_count:count.rows[0].n});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось удалить подписчика"})}
});
app.get("/api/channels/invite/:code",auth,async(req,res)=>{
 try{
  const r=await pool.query("SELECT id,username,title,description,avatar_url,is_public FROM public_entities WHERE entity_type='channel' AND invite_code=$1",[req.params.code]);
  if(!r.rowCount)return res.status(404).json({error:"Приглашение недействительно"});
  res.json(r.rows[0]);
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось открыть приглашение"})}
});
app.post("/api/channels/invite/:code/join",auth,async(req,res)=>{
 try{
  const r=await pool.query("SELECT id FROM public_entities WHERE entity_type='channel' AND invite_code=$1",[req.params.code]);
  if(!r.rowCount)return res.status(404).json({error:"Приглашение недействительно"});
  await pool.query("INSERT INTO channel_subscriptions(channel_id,user_id) VALUES($1,$2::text) ON CONFLICT DO NOTHING",[r.rows[0].id,req.user.id]);
  res.json({ok:true,id:r.rows[0].id});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось вступить в канал"})}
});
app.get("/api/panel/channels",panelAuth,async(req,res)=>{
 try{res.json((await pool.query("SELECT e.id,e.title,e.username,e.is_verified,e.verification_company,e.verification_badge,e.created_at,u.username AS owner_username FROM public_entities e JOIN users u ON u.id=e.created_by WHERE e.entity_type='channel' ORDER BY e.created_at DESC")).rows)}
 catch(e){res.status(500).json({error:"Не удалось загрузить каналы"})}
});
app.patch("/api/panel/channels/:id/verification",panelAuth,async(req,res)=>{
 const verified=req.body.verified===true,company=String(req.body.company||"Exlent").trim().slice(0,100),badge=["official","business","creator"].includes(req.body.badge)?req.body.badge:"official";
 try{const r=await pool.query("UPDATE public_entities SET is_verified=$1,verification_company=$2,verification_badge=$3 WHERE id=$4 AND entity_type='channel' RETURNING id,title,username,is_verified,verification_company,verification_badge",[verified,verified?company:null,verified?badge:null,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Канал не найден"});res.json(r.rows[0])}
 catch(e){res.status(500).json({error:"Не удалось изменить верификацию"})}
});

// Search the real users table by any part of username or display name.
app.get("/api/users/search",auth,async(req,res)=>{
 const q=String(req.query.q||"").trim().replace(/^@/,"").slice(0,50);
 if(!q)return res.json([]);
 try{
  const pattern="%"+q+"%";
  const r=await pool.query(`SELECT * FROM (
   SELECT id::text AS id,'user'::text AS entity_type,username,display_name AS title,bio AS description,avatar_url,is_verified,verification_company,verification_badge,is_premium,premium_until,profile_icon,created_at FROM users WHERE id::text<>$1::text AND (username ILIKE $2 OR display_name ILIKE $2)
   UNION ALL
   SELECT id::text AS id,entity_type,username,title,description,avatar_url,is_verified,verification_company,verification_badge,false AS is_premium,NULL::timestamptz AS premium_until,NULL::text AS profile_icon,created_at FROM public_entities WHERE (username ILIKE $2 OR title ILIKE $2) AND (entity_type<>'channel' OR is_public=true OR created_by::text=$1::text OR EXISTS(SELECT 1 FROM channel_subscriptions s WHERE s.channel_id=public_entities.id::text AND s.user_id=$1::text))
  ) found ORDER BY CASE WHEN lower(username)=lower($3) THEN 0 WHEN lower(username) LIKE lower($4) THEN 1 ELSE 2 END,title LIMIT 25`,[req.user.id,pattern,q,q+"%"]);
  res.json(r.rows);
 }catch(e){console.error("entity search",e);res.status(500).json({error:"Не удалось выполнить поиск"})}
});
app.get("/api/chats",auth,async(req,res)=>{try{res.json((await pool.query(chatSql,[req.user.id])).rows)}catch(e){console.error(e);res.status(500).json({error:"Не удалось загрузить чаты"})}});

app.get("/api/chat-settings",auth,async(req,res)=>{try{const r=await pool.query("SELECT conversation_id,folder,pinned,archived,muted_until,wallpaper FROM chat_user_settings WHERE user_id=$1",[req.user.id]);res.json(r.rows)}catch(e){res.status(500).json({error:"Не удалось загрузить настройки чатов"})}});
app.patch("/api/chats/:id/settings",auth,async(req,res)=>{try{const member=await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!member.rowCount)return res.sendStatus(404);const b=req.body||{},folder=["all","personal","work","family","friends"].includes(b.folder)?b.folder:null,pinned=typeof b.pinned==="boolean"?b.pinned:null,archived=typeof b.archived==="boolean"?b.archived:null,wallpaper=["default","soft","midnight","paper","gradient"].includes(b.wallpaper)?b.wallpaper:null,muted=b.muted_until===null?null:(b.muted_until?new Date(b.muted_until):undefined);const r=await pool.query(`INSERT INTO chat_user_settings(user_id,conversation_id,folder,pinned,archived,wallpaper,muted_until) VALUES($1,$2,COALESCE($3,'all'),COALESCE($4,false),COALESCE($5,false),COALESCE($6,'default'),$7) ON CONFLICT(user_id,conversation_id) DO UPDATE SET folder=COALESCE($3,chat_user_settings.folder),pinned=COALESCE($4,chat_user_settings.pinned),archived=COALESCE($5,chat_user_settings.archived),wallpaper=COALESCE($6,chat_user_settings.wallpaper),muted_until=CASE WHEN $8 THEN $7 ELSE chat_user_settings.muted_until END,updated_at=now() RETURNING conversation_id,folder,pinned,archived,muted_until,wallpaper`,[req.user.id,req.params.id,folder,pinned,archived,wallpaper,muted??null, Object.prototype.hasOwnProperty.call(b,"muted_until")]);res.json(r.rows[0])}catch(e){console.error(e);res.status(500).json({error:"Не удалось сохранить настройки чата"})}});
app.get("/api/chats/:id/search",auth,async(req,res)=>{const q=String(req.query.q||"").trim().slice(0,120);if(!q)return res.json([]);try{const member=await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!member.rowCount)return res.sendStatus(404);const r=await pool.query(`SELECT m.id,m.body,m.created_at,m.sender_id,m.media_id,CASE WHEN m.media_id IS NULL THEN NULL ELSE json_build_object('id',cm.id,'file_name',cm.file_name,'mime_type',cm.mime_type,'file_size',cm.file_size) END AS media FROM messages m LEFT JOIN chat_media cm ON cm.id=m.media_id WHERE m.conversation_id=$1 AND (m.body ILIKE $2 OR COALESCE(cm.file_name,'') ILIKE $2) ORDER BY m.created_at DESC LIMIT 60`,[req.params.id,"%"+q+"%"]);res.json(r.rows)}catch(e){console.error(e);res.status(500).json({error:"Ошибка поиска по истории"})}});
app.get("/api/chats/:id/media-center",auth,async(req,res)=>{try{const member=await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!member.rowCount)return res.sendStatus(404);const r=await pool.query(`SELECT m.id,m.conversation_id,m.body,m.created_at,m.sender_id,json_build_object('id',cm.id,'file_name',cm.file_name,'mime_type',cm.mime_type,'file_size',cm.file_size) AS media FROM messages m JOIN chat_media cm ON cm.id=m.media_id WHERE m.conversation_id=$1 ORDER BY m.created_at DESC LIMIT 120`,[req.params.id]);res.json(r.rows)}catch(e){console.error(e);res.status(500).json({error:"Не удалось загрузить медиацентр"})}});
app.get("/api/me/media-center",auth,async(req,res)=>{try{const r=await pool.query(`SELECT m.id,m.conversation_id,m.body,m.created_at,m.sender_id,json_build_object('id',cm.id,'file_name',cm.file_name,'mime_type',cm.mime_type,'file_size',cm.file_size) AS media FROM messages m JOIN chat_media cm ON cm.id=m.media_id WHERE m.sender_id=$1 ORDER BY m.created_at DESC LIMIT 240`,[req.user.id]);res.json(r.rows)}catch(e){console.error(e);res.status(500).json({error:"Не удалось загрузить ваши медиа"})}});
app.get("/api/chats/:id/scheduled",auth,async(req,res)=>{try{const member=await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!member.rowCount)return res.sendStatus(404);const r=await pool.query("SELECT id,conversation_id,body,send_at FROM scheduled_messages WHERE conversation_id=$1 AND sender_id=$2 AND sent_at IS NULL ORDER BY send_at",[req.params.id,req.user.id]);res.json(r.rows)}catch(e){res.status(500).json({error:"Не удалось загрузить отложенные сообщения"})}});
app.post("/api/chats/:id/scheduled",auth,async(req,res)=>{const body=String(req.body.body||"").trim(),sendAt=new Date(req.body.send_at);if(!body||body.length>10000||!Number.isFinite(sendAt.getTime())||sendAt.getTime()<Date.now()+30000||sendAt.getTime()>Date.now()+90*86400000)return res.status(400).json({error:"Укажи текст и время минимум через 30 секунд, не дальше 90 дней"});try{const member=await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!member.rowCount)return res.sendStatus(404);const r=await pool.query("INSERT INTO scheduled_messages(conversation_id,sender_id,body,send_at) VALUES($1,$2,$3,$4) RETURNING id,conversation_id,body,send_at",[req.params.id,req.user.id,body,sendAt]);res.status(201).json(r.rows[0])}catch(e){console.error(e);res.status(500).json({error:"Не удалось запланировать сообщение"})}});
app.delete("/api/chats/:id/scheduled/:messageId",auth,async(req,res)=>{try{const r=await pool.query("DELETE FROM scheduled_messages WHERE id=$1 AND conversation_id=$2 AND sender_id=$3 AND sent_at IS NULL RETURNING id",[req.params.messageId,req.params.id,req.user.id]);if(!r.rowCount)return res.sendStatus(404);res.json({ok:true})}catch(e){res.status(500).json({error:"Не удалось отменить отправку"})}});

app.post("/api/chats/direct",auth,async(req,res)=>{
 const username=String(req.body.username||"").trim().toLowerCase().replace(/^@/,"");
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const found=await client.query("SELECT id FROM users WHERE lower(username)=lower($1)",[username]);
  if(!found.rows[0]){await client.query("ROLLBACK");return res.status(404).json({error:"Пользователь не найден"})}
  const peerId=found.rows[0].id;
  if(peerId===req.user.id){await client.query("ROLLBACK");return res.status(400).json({error:"Нельзя написать самому себе"})}
  const lockKey=[req.user.id,peerId].sort().join(":");
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[lockKey]);
  const existing=await client.query(`SELECT c.id FROM conversations c
    JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
    JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
    WHERE c.is_group=false AND (SELECT count(*) FROM conversation_members z WHERE z.conversation_id=c.id)=2
    LIMIT 1`,[req.user.id,peerId]);
  let id=existing.rows[0]?.id;
  if(!id){
   id=(await client.query("INSERT INTO conversations DEFAULT VALUES RETURNING id")).rows[0].id;
   await client.query("INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2),($1,$3)",[id,req.user.id,peerId]);
  }
  await client.query("COMMIT");
  io.to("user:"+req.user.id).to("user:"+peerId).emit("chats:updated");
  res.json({id});
 }catch(e){await client.query("ROLLBACK");console.error(e);res.status(500).json({error:"Не удалось создать чат"})}
 finally{client.release()}
});
app.get("/api/chats/:id/messages",auth,async(req,res)=>{
 try{
  const member=await pool.query("UPDATE conversation_members SET last_read_at=now() WHERE conversation_id=$1 AND user_id=$2 RETURNING 1",[req.params.id,req.user.id]);
  if(!member.rowCount)return res.sendStatus(404);
  const r=await pool.query(`SELECT m.id,m.conversation_id,m.body,m.created_at,m.edited_at,m.sender_id,u.username,u.display_name,u.is_verified,m.reply_to_id,m.media_id,(SELECT json_build_object('id',cm.id,'file_name',cm.file_name,'mime_type',cm.mime_type,'file_size',cm.file_size) FROM chat_media cm WHERE cm.id=m.media_id) AS media,
 (SELECT json_build_object('id',rm.id,'body',rm.body,'sender_id',rm.sender_id,'display_name',ru.display_name) FROM messages rm JOIN users ru ON ru.id=rm.sender_id WHERE rm.id::text=m.reply_to_id) AS reply_to,
 COALESCE((SELECT json_agg(json_build_object('emoji',x.emoji,'count',x.cnt,'mine',x.mine)) FROM (SELECT emoji,count(*)::int cnt,bool_or(user_id=$2) mine FROM message_reactions WHERE message_id=m.id::text GROUP BY emoji) x),'[]'::json) AS reactions,
 CASE WHEN COALESCE((u.privacy_settings->>'readReceipts')::boolean,true)=false THEN false ELSE COALESCE((SELECT bool_or(cm.user_id<>m.sender_id AND cm.last_read_at>=m.created_at) FROM conversation_members cm WHERE cm.conversation_id=m.conversation_id),false) END AS is_read
 FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=$1 ORDER BY m.created_at DESC LIMIT 100`,[req.params.id,req.user.id]);
  io.to("user:"+req.user.id).emit("chats:updated");
  res.json(r.rows.reverse());
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось загрузить сообщения"})}
});
app.post("/api/chats/:id/read",auth,async(req,res)=>{
 const r=await pool.query("UPDATE conversation_members SET last_read_at=now() WHERE conversation_id=$1 AND user_id=$2 RETURNING 1",[req.params.id,req.user.id]);
 if(!r.rowCount)return res.sendStatus(404);
 io.to("user:"+req.user.id).emit("chats:updated");
 res.json({ok:true});
});
app.post("/api/chats/:id/messages",auth,async(req,res)=>{
 const body=String(req.body.body||"").trim();
 const replyTo=req.body.reply_to_id?String(req.body.reply_to_id):null;
 if(!body||body.length>10000)return res.status(400).json({error:"Пустое или слишком длинное сообщение"});
 try{
  const members=await pool.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1",[req.params.id]);
  if(!members.rowCount||!members.rows.some(m=>m.user_id===req.user.id))return res.sendStatus(404);
  if(replyTo){const parent=await pool.query("SELECT id FROM messages WHERE id::text=$1 AND conversation_id=$2",[replyTo,req.params.id]);if(!parent.rowCount)return res.status(400).json({error:"Сообщение для ответа не найдено"})}
  const msg=(await pool.query("INSERT INTO messages(conversation_id,sender_id,body,reply_to_id) VALUES($1,$2,$3,$4) RETURNING id,conversation_id,sender_id,body,created_at,reply_to_id",[req.params.id,req.user.id,body,replyTo])).rows[0];
  if(replyTo){msg.reply_to=(await pool.query("SELECT m.id,m.body,m.sender_id,u.display_name FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.id::text=$1",[replyTo])).rows[0]}
  msg.username=req.user.username;msg.display_name=req.user.displayName;
  for(const member of members.rows)io.to("user:"+member.user_id).emit("message",msg);
  const recipientIds=members.rows.map(m=>m.user_id).filter(id=>String(id)!==String(req.user.id));
  for(const recipientId of recipientIds){const muted=await pool.query("SELECT muted_until FROM chat_user_settings WHERE user_id=$1 AND conversation_id=$2",[recipientId,req.params.id]);if(!muted.rows[0]?.muted_until||new Date(muted.rows[0].muted_until)<new Date())sendUserPush(recipientId,{title:"Exlent · "+(req.user.displayName||req.user.username),body:body.slice(0,180),conversationId:req.params.id,tag:"exlent-chat-"+req.params.id,url:"/?chat="+encodeURIComponent(req.params.id)});}
  res.status(201).json(msg);
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось отправить сообщение"})}
});

app.post('/api/chats/:id/media',auth,mediaUpload.single('file'),async(req,res)=>{try{const f=req.file;if(!f)return res.status(400).json({error:'Выбери файл'});const img=f.mimetype.startsWith('image/'),vid=f.mimetype.startsWith('video/'),audio=f.mimetype.startsWith('audio/');if(!img&&!vid&&!audio)return res.status(400).json({error:'Поддерживаются фото, видео и аудио'});if(img&&f.size>12*1024*1024)return res.status(413).json({error:'Фото до 12 МБ'});if(vid&&f.size>25*1024*1024)return res.status(413).json({error:'Видео до 25 МБ'});if(audio&&f.size>20*1024*1024)return res.status(413).json({error:'Аудио до 20 МБ'});const m=await pool.query('SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2',[req.params.id,req.user.id]);if(!m.rowCount)return res.sendStatus(404);const id=randomUUID(),rawName=String(f.originalname||'media'),name=(rawName.includes('Ð')||rawName.includes('Ñ')?Buffer.from(rawName,'latin1').toString('utf8'):rawName).slice(0,180),caption=String(req.body.caption||'').trim().slice(0,1000);await pool.query('INSERT INTO chat_media(id,conversation_id,owner_id,file_name,mime_type,file_size,data) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,req.params.id,req.user.id,name,f.mimetype,f.size,f.buffer]);const msg=(await pool.query('INSERT INTO messages(conversation_id,sender_id,body,media_id) VALUES($1,$2,$3,$4) RETURNING id,conversation_id,sender_id,body,created_at,media_id',[req.params.id,req.user.id,caption||name,id])).rows[0];msg.media={id,file_name:name,mime_type:f.mimetype,file_size:f.size};msg.username=req.user.username;msg.display_name=req.user.displayName;const members=await pool.query('SELECT user_id FROM conversation_members WHERE conversation_id=$1',[req.params.id]);for(const x of members.rows)io.to('user:'+x.user_id).emit('message',msg);res.status(201).json(msg)}catch(e){console.error(e);res.status(500).json({error:'Не удалось отправить медиа'})}});
app.get('/api/media/:id',mediaAuth,async(req,res)=>{try{const r=await pool.query('SELECT cm.data,cm.mime_type,cm.file_size FROM chat_media cm JOIN conversation_members m ON m.conversation_id=cm.conversation_id::uuid WHERE cm.id=$1 AND m.user_id=$2',[req.params.id,req.user.id]);if(!r.rowCount)return res.sendStatus(404);const f=r.rows[0];res.setHeader('Content-Type',f.mime_type);res.setHeader('Content-Length',f.file_size);res.setHeader('Cache-Control','private, max-age=86400');res.send(f.data)}catch(e){console.error(e);res.sendStatus(500)}});
app.patch("/api/chats/:id/messages/:messageId",auth,async(req,res)=>{
 const body=String(req.body.body||"").trim();
 if(!body||body.length>10000)return res.status(400).json({error:"Сообщение не должно быть пустым или длиннее 10000 символов"});
 try{
  const r=await pool.query("UPDATE messages SET body=$1,edited_at=now() WHERE id::text=$2 AND conversation_id=$3 AND sender_id=$4 RETURNING id,conversation_id,sender_id,body,created_at,edited_at,media_id",[body,req.params.messageId,req.params.id,req.user.id]);
  if(!r.rowCount)return res.status(404).json({error:"Сообщение не найдено или принадлежит другому пользователю"});
  const msg=r.rows[0];
  const members=await pool.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1",[req.params.id]);
  for(const member of members.rows)io.to("user:"+member.user_id).emit("message:updated",msg);
  res.json(msg);
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось изменить сообщение"})}
});
app.delete("/api/chats/:id/messages/:messageId",auth,async(req,res)=>{
 try{
  const found=await pool.query("SELECT id,media_id FROM messages WHERE id::text=$1 AND conversation_id=$2 AND sender_id=$3",[req.params.messageId,req.params.id,req.user.id]);
  if(!found.rowCount)return res.status(404).json({error:"Сообщение не найдено или принадлежит другому пользователю"});
  const mediaId=found.rows[0].media_id;
  await pool.query("DELETE FROM message_reactions WHERE message_id=$1",[req.params.messageId]);
  await pool.query("DELETE FROM messages WHERE id=$1",[found.rows[0].id]);
  if(mediaId)await pool.query("DELETE FROM chat_media WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM messages WHERE media_id=$1)",[mediaId]);
  const payload={conversation_id:req.params.id,message_id:req.params.messageId};
  const members=await pool.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1",[req.params.id]);
  for(const member of members.rows)io.to("user:"+member.user_id).emit("message:deleted",payload);
  res.json({ok:true,...payload});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось удалить сообщение"})}
});
app.post("/api/chats/:id/messages/:messageId/reactions",auth,async(req,res)=>{
 const emoji=String(req.body.emoji||"").trim();
 if(!["👍","❤️","🔥","😂","😮","😢","👏","🎉"].includes(emoji))return res.status(400).json({error:"Недопустимая реакция"});
 try{
  const member=await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[req.params.id,req.user.id]);
  if(!member.rowCount)return res.sendStatus(404);
  const exists=await pool.query("SELECT 1 FROM messages WHERE id::text=$1 AND conversation_id=$2",[req.params.messageId,req.params.id]);
  if(!exists.rowCount)return res.sendStatus(404);
  const prior=await pool.query("SELECT 1 FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3",[req.params.messageId,String(req.user.id),emoji]);
  if(prior.rowCount)await pool.query("DELETE FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3",[req.params.messageId,String(req.user.id),emoji]);
  else await pool.query("INSERT INTO message_reactions(message_id,user_id,emoji) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[req.params.messageId,String(req.user.id),emoji]);
  const reactions=(await pool.query("SELECT emoji,count(*)::int AS count,bool_or(user_id=$2) AS mine FROM message_reactions WHERE message_id=$1 GROUP BY emoji",[req.params.messageId,String(req.user.id)])).rows;
  const members=await pool.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1",[req.params.id]);
  for(const m of members.rows)io.to("user:"+m.user_id).emit("reaction:updated",{conversation_id:req.params.id,message_id:req.params.messageId,reactions});
  res.json({reactions});
 }catch(e){console.error(e);res.status(500).json({error:"Не удалось сохранить реакцию"})}
});


setInterval(async()=>{try{const due=await pool.query("SELECT id,conversation_id,sender_id,body FROM scheduled_messages WHERE sent_at IS NULL AND send_at<=now() ORDER BY send_at LIMIT 30");for(const item of due.rows){const client=await pool.connect();try{await client.query("BEGIN");const lock=await client.query("UPDATE scheduled_messages SET sent_at=now() WHERE id=$1 AND sent_at IS NULL RETURNING id",[item.id]);if(!lock.rowCount){await client.query("ROLLBACK");continue}const members=await client.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1",[item.conversation_id]);if(!members.rowCount){await client.query("DELETE FROM scheduled_messages WHERE id=$1",[item.id]);await client.query("COMMIT");continue}const msg=(await client.query("INSERT INTO messages(conversation_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,conversation_id,sender_id,body,created_at",[item.conversation_id,item.sender_id,item.body])).rows[0];await client.query("COMMIT");for(const m of members.rows)io.to("user:"+m.user_id).emit("message",msg);io.to("user:"+item.sender_id).emit("chats:updated")}catch(e){await client.query("ROLLBACK");console.error("scheduled message",e)}finally{client.release()}}}catch(e){console.error("scheduled queue",e)}},15000);
io.use((socket,next)=>{try{socket.user=jwt.verify(socket.handshake.auth?.token,secret);next()}catch{next(Error("unauthorized"))}});
const callSessions=new Map();
const presence=new Map();
const typingTimers=new Map();
const publishPresence=async(userId,online)=>{try{const r=await pool.query("SELECT cm.user_id,u.privacy_settings,u.last_seen FROM conversation_members cm JOIN conversation_members own ON own.conversation_id=cm.conversation_id JOIN users u ON u.id=$1 WHERE own.user_id=$1 AND cm.user_id<>$1",[userId]);for(const row of r.rows){const visible=row.privacy_settings?.lastSeen!=="nobody";io.to("user:"+row.user_id).emit("presence:updated",{user_id:userId,online:online&&visible,last_seen:visible?row.last_seen:null,hidden:!visible})}}catch(e){console.error("presence publish",e)}};
io.on("connection",async socket=>{

 socket.join("user:"+socket.user.id);
 const notifyCallUpdate=async(session,status)=>{try{await pool.query("UPDATE call_history SET status=$1,started_at=CASE WHEN $1='active' THEN now() ELSE started_at END,ended_at=CASE WHEN $1 IN ('ended','rejected','missed','failed') THEN now() ELSE ended_at END WHERE id=$2",[status,session.callId]);for(const id of [session.callerId,session.calleeId])io.to("user:"+id).emit("call:history-updated",{callId:session.callId,status})}catch(e){console.error("call history",e)}};
 const allowedCall=callId=>{const c=callSessions.get(String(callId));return c&&(c.callerId===userId||c.calleeId===userId)?c:null};
 socket.on("call:sync",()=>{for(const c of callSessions.values()){if(c.calleeId===userId&&c.status==="ringing")socket.emit("call:incoming",{callId:c.callId,conversationId:c.conversationId,caller:c.caller,video:c.video,offer:c.offer})}});
 socket.on("call:invite",async data=>{try{const callId=String(data?.callId||""),conversationId=String(data?.conversationId||""),targetId=String(data?.targetUserId||"");if(!callId||!conversationId||!targetId||!data?.offer)return;const check=await pool.query("SELECT c.is_group,peer.user_id AS peer_id,caller.username,caller.display_name,caller.avatar_url FROM conversations c JOIN conversation_members own ON own.conversation_id=c.id AND own.user_id=$2 JOIN conversation_members peer ON peer.conversation_id=c.id AND peer.user_id<>$2 JOIN users caller ON caller.id=$2 WHERE c.id=$1 LIMIT 1",[conversationId,userId]);if(!check.rowCount||check.rows[0].is_group||String(check.rows[0].peer_id)!==targetId)return;const session={callId,conversationId,callerId:userId,calleeId:targetId,video:!!data.video,status:"ringing",offer:data.offer,caller:{id:userId,...check.rows[0]}};callSessions.set(callId,session);await pool.query("INSERT INTO call_history(id,conversation_id,caller_id,callee_id,video,status) VALUES($1,$2,$3,$4,$5,$6)",[callId,conversationId,userId,targetId,!!data.video,"ringing"]);io.to("user:"+targetId).emit("call:incoming",{callId,conversationId,caller:{id:userId,...check.rows[0]},video:!!data.video,offer:data.offer});sendUserPush(targetId,{title:"Входящий звонок · Exlent",body:(check.rows[0].display_name||check.rows[0].username||"Собеседник")+" звонит вам · "+(data.video?"видеозвонок":"аудиозвонок"),tag:"exlent-call-"+callId,url:"/"});setTimeout(()=>{const c=callSessions.get(callId);if(c&&c.status!=="active"){callSessions.delete(callId);notifyCallUpdate(c,"missed");io.to("user:"+c.callerId).emit("call:missed",{callId});io.to("user:"+c.calleeId).emit("call:missed",{callId})}},60000)}catch(e){console.error("call invite",e)}});
 socket.on("call:accept",async data=>{const c=allowedCall(data?.callId);if(!c||userId!==c.calleeId||!data?.answer)return;c.status="active";await notifyCallUpdate(c,"active");io.to("user:"+c.callerId).emit("call:accepted",{callId:c.callId,answer:data.answer})});
 socket.on("call:ice",data=>{const c=allowedCall(data?.callId);if(!c||!data?.candidate)return;const target=c.callerId===userId?c.calleeId:c.callerId;io.to("user:"+target).emit("call:ice",{callId:c.callId,candidate:data.candidate})});
 socket.on("call:reject",async data=>{const c=allowedCall(data?.callId);if(!c)return;callSessions.delete(c.callId);await notifyCallUpdate(c,"rejected");const target=c.callerId===userId?c.calleeId:c.callerId;io.to("user:"+target).emit("call:rejected",{callId:c.callId,by:userId})});
 socket.on("call:end",async data=>{const c=allowedCall(data?.callId);if(!c)return;callSessions.delete(c.callId);await notifyCallUpdate(c,"ended");const target=c.callerId===userId?c.calleeId:c.callerId;io.to("user:"+target).emit("call:ended",{callId:c.callId,by:userId})});

 const userId=socket.user.id;const sockets=presence.get(userId)||new Set();const wasOnline=sockets.size>0;sockets.add(socket.id);presence.set(userId,sockets);
 if(!wasOnline){await pool.query("UPDATE users SET last_seen=now() WHERE id=$1",[userId]);publishPresence(userId,true)}
 socket.on("presence:heartbeat",()=>{pool.query("UPDATE users SET last_seen=now() WHERE id=$1",[userId]).catch(()=>{})});
 socket.on("typing:start",async({conversation_id}={})=>{if(!conversation_id)return;try{const m=await pool.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id<>$2",[conversation_id,userId]);const own=await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",[conversation_id,userId]);if(!own.rowCount)return;for(const row of m.rows)io.to("user:"+row.user_id).emit("typing:updated",{conversation_id,userId,typing:true});const key=conversation_id+":"+userId;clearTimeout(typingTimers.get(key));typingTimers.set(key,setTimeout(()=>{for(const row of m.rows)io.to("user:"+row.user_id).emit("typing:updated",{conversation_id,userId,typing:false});typingTimers.delete(key)},5000))}catch(e){console.error("typing",e)}});
 socket.on("typing:stop",async({conversation_id}={})=>{if(!conversation_id)return;const key=conversation_id+":"+userId;clearTimeout(typingTimers.get(key));typingTimers.delete(key);try{const m=await pool.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id<>$2",[conversation_id,userId]);for(const row of m.rows)io.to("user:"+row.user_id).emit("typing:updated",{conversation_id,userId,typing:false})}catch{}});
 socket.on("disconnect",()=>{const current=presence.get(userId);if(current){current.delete(socket.id);if(!current.size){presence.delete(userId);for(const [callId,c] of callSessions){if(c.callerId===userId||c.calleeId===userId){callSessions.delete(callId);notifyCallUpdate(c,"ended");const other=c.callerId===userId?c.calleeId:c.callerId;io.to("user:"+other).emit("call:ended",{callId,by:userId})}}pool.query("UPDATE users SET last_seen=now() WHERE id=$1",[userId]).then(()=>publishPresence(userId,false)).catch(()=>{})}}});
 try{
  const rooms=await pool.query("SELECT conversation_id FROM conversation_members WHERE user_id=$1",[socket.user.id]);
  for(const row of rooms.rows)socket.join(row.conversation_id);
 }catch(e){console.error("socket rooms",e)}
});

app.get("/api/calls/ice",auth,(req,res)=>{const servers=[{urls:["stun:stun.cloudflare.com:3478","stun:stun.l.google.com:19302"]}];const urls=String(process.env.TURN_URLS||"").split(",").map(x=>x.trim()).filter(Boolean);const shared=process.env.TURN_SHARED_SECRET;if(urls.length&&shared){const ttl=Math.max(300,Math.min(86400,Number(process.env.TURN_TTL_SECONDS)||3600));const username=(Math.floor(Date.now()/1000)+ttl)+":"+req.user.id;const credential=createHmac("sha1",shared).update(username).digest("base64");servers.push({urls,username,credential})}res.json({iceServers:servers,turnConfigured:servers.length>1})});
app.get("/api/calls",auth,async(req,res)=>{try{const r=await pool.query("SELECT h.id,h.conversation_id,h.video,h.status,h.created_at,h.started_at,h.ended_at,CASE WHEN h.caller_id=$1 THEN h.callee_id ELSE h.caller_id END AS peer_id,u.username,u.display_name,u.avatar_url,(h.caller_id=$1) AS outgoing FROM call_history h JOIN users u ON u.id::text=CASE WHEN h.caller_id=$1 THEN h.callee_id ELSE h.caller_id END WHERE h.caller_id=$1 OR h.callee_id=$1 ORDER BY h.created_at DESC LIMIT 60",[req.user.id]);res.json(r.rows)}catch(e){console.error(e);res.status(500).json({error:"Не удалось загрузить историю звонков"})}});
app.get("/api/panel/users",panelAuth,async(req,res)=>{const q=String(req.query.q||"").trim().replace(/^@/,"").slice(0,60);if(!q)return res.json([]);try{const like="%"+q+"%";const r=await pool.query("SELECT id,username,display_name,avatar_url,bio,is_verified,verification_company,verification_badge,is_premium,premium_until,profile_icon,created_at FROM users WHERE username ILIKE $1 OR display_name ILIKE $1 OR id::text ILIKE $1 ORDER BY CASE WHEN lower(username)=lower($2) THEN 0 WHEN lower(username) LIKE lower($3) THEN 1 ELSE 2 END,display_name LIMIT 40",[like,q,q+"%"]);res.json(r.rows)}catch(e){console.error(e);res.status(500).json({error:"Не удалось найти аккаунты"})}});
app.put("/api/panel/users/:id/verification",panelAuth,async(req,res)=>{const company=String(req.body.company||"").trim().slice(0,60),badge=String(req.body.badge||"").trim();if(!company||!["official","business","creator"].includes(badge))return res.status(400).json({error:"Выберите компанию и значок"});try{const r=await pool.query("UPDATE users SET is_verified=true,verification_company=$1,verification_badge=$2 WHERE id::text=$3 RETURNING "+safeUser,[company,badge,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Аккаунт не найден"});io.emit("profile:updated",r.rows[0]);res.json(r.rows[0])}catch(e){console.error(e);res.status(500).json({error:"Не удалось выдать верификацию"})}});
app.put("/api/panel/users/:id/premium",panelAuth,async(req,res)=>{const days=req.body.days===null?null:Number(req.body.days);if(days!==null&&(!Number.isInteger(days)||days<1||days>3650))return res.status(400).json({error:"Срок: от 1 до 3650 дней или null для бессрочного Premium"});try{const r=await pool.query("UPDATE users SET is_premium=true,premium_until=$1 WHERE id::text=$2 RETURNING "+safeUser,[days===null?null:new Date(Date.now()+days*86400000),req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Аккаунт не найден"});io.emit("profile:updated",r.rows[0]);res.json(r.rows[0])}catch(e){console.error(e);res.status(500).json({error:"Не удалось выдать Premium"})}});
app.put("/api/panel/users/:id/profile-icon",panelAuth,async(req,res)=>{const icon=req.body.icon===null?null:String(req.body.icon||"");const allowed=["invisible","verified","verillia","android_crown","vip_star","technomancer_card","team_icon","new_user","mail_online","mail_offline","wolf","griffin","phoenix","unicorn","kraken","minotaur","golem","fairy","centaur","knight","archer","mage","rogue","paladin","necromancer","priestess","berserker","cyborg","ai_core","astronaut","starship_pilot","android","alien","technomancer","mecha","zeus","odin","anubis","bastet","athena","loki","thor","ganesha","king","queen","prince","princess","wizard","warlock","oracle","sorceress","sorcerer","premium_crown","royal_staff","magic_orb","ancient_tome","treasure_chest","guild_crest","d20_die","character_sheet"];if(icon&&!allowed.includes(icon))return res.status(400).json({error:"Неизвестный значок"});try{const r=await pool.query("UPDATE users SET profile_icon=$1 WHERE id::text=$2 RETURNING "+safeUser,[icon,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Аккаунт не найден"});io.emit("profile:updated",r.rows[0]);res.json(r.rows[0])}catch(e){console.error(e);res.status(500).json({error:"Не удалось назначить значок"})}});
app.delete("/api/panel/users/:id/premium",panelAuth,async(req,res)=>{try{const r=await pool.query("UPDATE users SET is_premium=false,premium_until=NULL WHERE id::text=$1 RETURNING "+safeUser,[req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Аккаунт не найден"});io.emit("profile:updated",r.rows[0]);res.json(r.rows[0])}catch(e){console.error(e);res.status(500).json({error:"Не удалось снять Premium"})}});
app.delete("/api/panel/users/:id/verification",panelAuth,async(req,res)=>{try{const r=await pool.query("UPDATE users SET is_verified=false,verification_company=NULL,verification_badge=NULL WHERE id::text=$1 RETURNING "+safeUser,[req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Аккаунт не найден"});io.emit("profile:updated",r.rows[0]);res.json(r.rows[0])}catch(e){console.error(e);res.status(500).json({error:"Не удалось отозвать верификацию"})}});
app.get("/control",(req,res)=>res.sendFile(path.join(dir,"control","index.html")));

app.use("/control",express.static(path.join(dir,"control")));
app.use(express.static(path.join(dir,"dist")));
app.get("*",(req,res)=>res.sendFile(path.join(dir,"dist","index.html")));
http.listen(process.env.PORT||10000,"0.0.0.0",()=>console.log("exlent. online"));