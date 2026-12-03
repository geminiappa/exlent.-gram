import React,{useEffect,useMemo,useState}from"react";
import{createRoot}from"react-dom/client";
import{io}from"socket.io-client";
import"./style.css";

const menuGroups=[
 [{i:"♙",t:"Мой профиль",a:"profile"},{i:"♧",t:"Создать группу",a:"group"},{i:"♢",t:"Создать канал",a:"channel"}],
 [{i:"✧",t:"AI Чат",a:"ai"},{i:"▱",t:"Закладки",a:"saved"},{i:"▣",t:"Альбомы",a:"albums"},{i:"☷",t:"Список дел",a:"tasks"},{i:"▣",t:"Кошелёк",a:"wallet"},{i:"♢",t:"Рекламная платформа",a:"ads"}],
 [{i:"♙",t:"Контакты",a:"contacts"},{i:"♧",t:"Звонки",a:"calls"},{i:"▱",t:"Избранное",a:"favorites"},{i:"⚙",t:"Настройки",a:"settings"},{i:"☾",t:"Ночной режим",a:"theme"}]
];
const initials=s=>(s||"?").trim().slice(0,1).toUpperCase();
function App(){
 const[token,setToken]=useState(localStorage.getItem("exlent_token")||""),[user,setUser]=useState(null),[chats,setChats]=useState([]),[active,setActive]=useState(null),[messages,setMessages]=useState([]),[text,setText]=useState(""),[query,setQuery]=useState(""),[searchResults,setSearchResults]=useState([]),[mode,setMode]=useState("login"),[form,setForm]=useState({username:"",displayName:"",password:""}),[error,setError]=useState(""),[modal,setModal]=useState(false),[busy,setBusy]=useState(false),[drawer,setDrawer]=useState(false),[dark,setDark]=useState(true),[notice,setNotice]=useState("");
 const socket=useMemo(()=>token?io({auth:{token},transports:["websocket","polling"]}):null,[token]);
 const req=async(url,opts={})=>{const r=await fetch("/api"+url,{...opts,headers:{"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{}),...opts.headers}}),d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||"Ошибка");return d};
 const logout=()=>{localStorage.removeItem("exlent_token");setToken("");setUser(null);setChats([]);setActive(null)};
 const refreshChats=async()=>{try{setChats(await req("/chats"))}catch(e){setError(e.message)}};
 async function load(){try{const [me,list]=await Promise.all([req("/me"),req("/chats")]);setUser(me);setChats(list)}catch{logout()}}
 useEffect(()=>{if(token)load()},[token]);
 useEffect(()=>{if(token&&location.pathname.startsWith("/u/"))openProfile(decodeURIComponent(location.pathname.slice(3)))},[token]);
 useEffect(()=>{
  if(!socket)return;
  const onMessage=m=>{
   if(active?.id===m.conversation_id){
    setMessages(old=>old.some(x=>x.id===m.id)?old:[...old,m]);
    if(m.sender_id!==user?.id)req("/chats/"+m.conversation_id+"/read",{method:"POST"}).then(refreshChats).catch(()=>{});
   }
   refreshChats();
  };
  socket.on("message",onMessage);
  socket.on("chats:updated",refreshChats);
  socket.on("connect_error",()=>setError("Проблема соединения. Переподключаемся…"));
  return()=>{socket.off("message",onMessage);socket.off("chats:updated",refreshChats);socket.disconnect()};
 },[socket,active?.id,user?.id]);
 useEffect(()=>{
  if(!active||!token)return;
  let alive=true;
  req("/chats/"+active.id+"/messages").then(rows=>{if(alive)setMessages(rows)}).catch(e=>setError(e.message));
  return()=>{alive=false};
 },[active?.id,token]);
 useEffect(()=>{
  if(!token||query.trim().length<1){setSearchResults([]);return}
  let cancelled=false;
  const timer=setTimeout(()=>req("/users/search?q="+encodeURIComponent(query.trim())).then(rows=>{if(!cancelled)setSearchResults(rows)}).catch(()=>{if(!cancelled)setSearchResults([])}),220);
  return()=>{cancelled=true;clearTimeout(timer)};
 },[query,token]);
 async function auth(e){e.preventDefault();setBusy(true);setError("");try{const d=await req("/auth/"+mode,{method:"POST",body:JSON.stringify(form)});localStorage.setItem("exlent_token",d.token);setToken(d.token)}catch(e){setError(e.message)}finally{setBusy(false)}}
 async function startChat(username){
  try{const d=await req("/chats/direct",{method:"POST",body:JSON.stringify({username})});const list=await req("/chats");setChats(list);setActive(list.find(c=>c.id===d.id)||null);socket?.emit("join",d.id);setQuery("");setSearchResults([]);setModal(false);setDrawer(false);setError("")}
  catch(e){setError(e.message)}
 }
 async function send(e){
  e.preventDefault();const body=text.trim();if(!body||!active)return;
  setText("");
  try{const saved=await req("/chats/"+active.id+"/messages",{method:"POST",body:JSON.stringify({body})});setMessages(old=>old.some(x=>x.id===saved.id)?old:[...old,saved]);refreshChats()}
  catch(e){setError(e.message);setText(body)}
 }
 function choose(item){
  setDrawer(false);
  if(item==="theme"){setDark(v=>!v);return}
  const labels={favorites:"Избранное",saved:"Закладки",profile:"Мой профиль",group:"Создание групп",channel:"Создание каналов",contacts:"Контакты",calls:"Звонки",ai:"AI Чат",albums:"Альбомы",tasks:"Список дел",wallet:"Кошелёк",ads:"Рекламная платформа",settings:"Настройки"};
  setNotice(item==="group"?"Группы подключим следующим этапом":item==="channel"?"Каналы подключим следующим этапом":"Раздел «"+(labels[item]||item)+"» будет добавлен отдельно");
 }
 const filtered=chats.filter(c=>(c.peer?.display_name||c.title||"").toLowerCase().includes(query.toLowerCase())||(c.peer?.username||"").toLowerCase().includes(query.toLowerCase().replace(/^@/,"")));
 if(!token||!user)return <main className="auth-screen"><div className="auth-card"><div className="brand">exlent<span>.</span></div><p className="muted">Твои разговоры. Твои люди.</p><h1>{mode==="login"?"С возвращением":"Создать аккаунт"}</h1><form onSubmit={auth}>{mode==="register"&&<input placeholder="Как тебя называть" value={form.displayName} onChange={e=>setForm({...form,displayName:e.target.value})} required/>}<input placeholder="@username" autoCapitalize="none" value={form.username} onChange={e=>setForm({...form,username:e.target.value})} required/><input placeholder="Пароль (от 8 символов)" type="password" value={form.password} onChange={e=>setForm({...form,password:e.target.value})} required/><button className="primary" disabled={busy}>{busy?"Подождите…":mode==="login"?"Войти":"Создать аккаунт"}</button></form>{error&&<p className="error">{error}</p>}<button className="link" onClick={()=>{setMode(mode==="login"?"register":"login");setError("")}}>{mode==="login"?"Нет аккаунта? Создать":"Уже есть аккаунт? Войти"}</button><small>Защищённое соединение · exlent.</small></div></main>;
 return <main className={"app-shell "+(dark?"dark":"light")}>
  <aside className="sidebar">
   <header className="side-head"><button className="hamburger" onClick={()=>setDrawer(true)} aria-label="Открыть меню"><span></span><span></span><span></span></button><div className="brand">exlent<span>.</span></div><button className="round" onClick={()=>setModal(true)}>＋</button></header>
   <div className="search"><span>⌕</span><input placeholder="Поиск людей и чатов" value={query} onChange={e=>setQuery(e.target.value)}/><button title="Фильтры">☷</button></div>
   {query.trim()&&<div className="search-results"><div className="result-caption">ЛЮДИ В EXLENT</div>{searchResults.map(person=><button className="person-result" key={person.id} onClick={()=>startChat(person.username)}><div className="avatar result-avatar">{initials(person.display_name)}</div><span><b>{person.display_name}</b><small>@{person.username}</small></span><i>Написать</i></button>)}{!searchResults.length&&<div className="no-results">Ищем пользователей…</div>}</div>}
   <div className="stories">{chats.slice(0,4).map(c=><button className="story" key={c.id} onClick={()=>setActive(c)}><span className="story-avatar">{initials(c.peer?.display_name||c.title)}</span></button>)}<button className="story saved-story" onClick={()=>choose("favorites")}>▱</button></div>
   <div className="chat-list">{filtered.map(c=><button key={c.id} className={"chat-row "+(active?.id===c.id?"selected":"")} onClick={()=>setActive(c)}><Avatar url={c.peer?.avatar_url} name={c.peer?.display_name||c.title}/><div className="chat-info"><b>{c.peer?.display_name||c.title||"Диалог"} <Tick verified={c.peer?.is_verified}/></b><p>{c.last_message||"Начните общение"}</p></div><div className="chat-meta"><time>{c.last_at?new Date(c.last_at).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}):""}</time>{c.unread_count>0&&<span className="unread">{c.unread_count>99?"99+":c.unread_count}</span>}</div></button>)}{!filtered.length&&<div className="empty-list">{query?"Чаты не найдены":"Здесь пока тихо.\nНачни новый диалог."}</div>}</div>
   <footer className="profile"><div className="avatar small">{initials(user.display_name)}</div><div><b>{user.display_name}</b><p>@{user.username}</p></div><button className="ghost" onClick={startEdit}>✎</button></footer>
   <nav className="mobile-nav"><button className="nav-active">◌<small>Чаты</small></button><button onClick={()=>choose("contacts")}>♧<small>Контакты</small></button><button onClick={()=>choose("calls")}>⌕<small>Звонки</small></button><button onClick={()=>setDrawer(true)}>☰<small>Меню</small></button></nav>
  </aside>
  <section className={"conversation "+(!active?"no-active":"")}>{active?<><header className="conversation-head"><button className="back" onClick={()=>setActive(null)}>‹</button><div className="avatar">{initials(active.peer?.display_name||active.title)}</div><div className="head-info"><b>{active.peer?.display_name||active.title||"Диалог"}</b><span>@{active.peer?.username||"exlent"}</span></div><button className="round" onClick={()=>setNotice("Информация о чате скоро появится")}>···</button></header><div className="messages">{messages.map(m=><div key={m.id} className={"message "+(m.sender_id===user.id?"mine":"")}><div>{m.body}</div><time>{new Date(m.created_at).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})} {m.sender_id===user.id&&<span className={"read-ticks "+(m.is_read?"read":"")}>{m.is_read?"✓✓":"✓"}</span>}</time></div>)}</div><form className="composer" onSubmit={send}><button type="button" className="attach" onClick={()=>setNotice("Отправка файлов добавим следующим этапом")}>＋</button><input placeholder="Сообщение..." value={text} onChange={e=>setText(e.target.value)}/><button className="send" disabled={!text.trim()}>↑</button></form></>:<div className="welcome"><div className="welcome-mark">e.</div><h2>Всё начинается с диалога.</h2><p>Выбери чат или найди человека, чтобы написать первым.</p><button className="primary" onClick={()=>setModal(true)}>Новое сообщение</button></div>}</section>
  {drawer&&<><div className="drawer-scrim" onClick={()=>setDrawer(false)}></div><aside className="drawer"><div className="drawer-profile"><div className="drawer-avatar">{initials(user.display_name)}</div><div className="drawer-name">{user.display_name}</div><div className="drawer-status" onClick={()=>setNotice("Эмодзи-статусы добавим позже")}>Установить эмодзи-статус <span>⌃</span></div></div><div className="account-list"><div className="account-row current"><span className="account-avatar">{initials(user.display_name)}</span><b>{user.display_name}</b><small>активен</small></div><button className="account-add" onClick={()=>setNotice("Переключение аккаунтов добавим следующим этапом")}><span>＋</span>Добавить аккаунт</button></div>{menuGroups.map((group,i)=><div className="drawer-group" key={i}>{group.map(item=><button key={item.a} className="drawer-item" onClick={()=>choose(item.a)}><span className="drawer-icon">{item.i}</span>{item.t}{item.a==="theme"&&<span className={"theme-switch "+(dark?"on":"")}></span>}</button>)}</div>)}<button className="drawer-item logout" onClick={logout}><span className="drawer-icon">↗</span>Выйти из аккаунта</button><div className="drawer-version">exlent. · версия 0.2</div></aside></>}
  {modal&&<div className="modal-backdrop" onClick={()=>setModal(false)}><div className="modal" onClick={e=>e.stopPropagation()}><button className="modal-close" onClick={()=>setModal(false)}>×</button><h2>Новое сообщение</h2><p className="muted">Введи часть имени или @username в поле поиска слева.</p><button className="primary" onClick={()=>setModal(false)}>Понятно</button></div></div>}
  {(error||notice)&&<div className="toast" onClick={()=>{setError("");setNotice("")}}>{error||notice} ×</div>}
 </main>
}
createRoot(document.getElementById("root")).render(<App/>);