export default {
 async fetch(request, env) {
  const url = new URL(request.url);

   if(url.pathname==="/import-bridge/state"&&request.method==="POST"){
    let body={};try{body=await request.json();}catch(_){return json({ok:false},400);}
    const importToken=String(body.token||request.headers.get("X-Import-Bridge-Key")||"");
    if(!/^[a-fA-F0-9-]{32,64}$/.test(importToken))return json({ok:false},401);
    const access=await db1(env,"SELECT user_id,COALESCE(purpose,'import') AS purpose FROM import_access_tokens WHERE token=? AND datetime(expires_at)>datetime('now')",[importToken]);
    if(!access)return json({ok:false,reason:"token_not_found_or_expired"},403);
    const admin=await db1(env,"SELECT 1 ok FROM admins WHERE user_id=? AND lower(COALESCE(username,''))='omono_v'",[access.user_id]);
    if(!admin)return json({ok:false,reason:"admin_not_authorized"},403);
    const tokenPurpose=String(access.purpose||"import");
    const emojiAllowedActions=["validate_token","get","set","delete","revoke_token","store_emoji_map"];
    if(tokenPurpose==="emoji"&&!emojiAllowedActions.includes(String(body.action||"")))return json({ok:false,reason:"emoji_token_scope_forbidden"},403);
    if(body.action==="validate_token")return json({ok:true,user_id:Number(access.user_id),purpose:tokenPurpose});
    if(body.action==="store_emoji_map"){
      if(tokenPurpose!=="emoji"||Number(access.user_id)!==2109569429)return json({ok:false,reason:"emoji_map_owner_only"},403);
      const input=body.emoji_map&&typeof body.emoji_map==="object"?body.emoji_map:{};
      const map={};
      for(const [glyph,id] of Object.entries(input).slice(0,500)){
        if(typeof glyph==="string"&&glyph.length>0&&glyph.length<=64&&/^\d+$/.test(String(id||"")))map[glyph]=String(id);
      }
      if(!Object.keys(map).length)return json({ok:false,reason:"empty_emoji_map"},400);
      await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('premium_emoji_map',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify(map)]);
      const letterCount=Object.keys(map).filter(glyph=>/^[A-Za-z]$/.test(glyph)).length;
      const digitCount=Object.keys(map).filter(glyph=>glyph&&/^[0-9]/.test(glyph)&&[...glyph].every(char=>/[0-9]/.test(char)||char.charCodeAt(0)===65039||char.charCodeAt(0)===8419)).length;
      try{
        await send(env,Number(access.user_id),"✅ <b>Premium dizayn ulandi!</b>\n\n🎞 Animatsion belgilar: <b>"+Object.keys(map).length+"</b>\n🔤 Harf belgilar: "+letterCount+"/26\n🔢 Raqam belgilar: "+digitCount+"/10\n✨ Qisqa sarlavhalar, tugmalar va narxlar mos Premium belgilar bilan yangilandi.",{reply_markup:adminKb(true)});
      }catch(error){console.log("Premium emoji success notification failed",String(error&&error.message||error));}
      return json({ok:true,stored:Object.keys(map).length});
    }
    if(body.action==="store_inspection"){
      const inspection=Array.isArray(body.inspection)?body.inspection:[];
      if(inspection.length>10)return json({ok:false,error:"Too many inspection records"},400);
      await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('import_inspection_result',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify({inspection,stored_at:now()})]);
      return json({ok:true,stored:inspection.length});
    }
    if(body.action==="migrate_series"){
      let currentSeriesCode="",stage="validate";
      try{
      const groups=Array.isArray(body.groups)?body.groups:[];
      if(!groups.length||groups.length>100)return json({ok:false,error:"Invalid migration groups"},400);
      let migrated=0,created=0,placeholders=0;
      const records=[];
      for(const group of groups){
        currentSeriesCode=String(group.series_code||"");stage="load_existing_series";
        const seriesCode=String(group.series_code||"").trim();
        const sourceTitle=String(group.title||"").trim().slice(0,180);
        const items=Array.isArray(group.items)?group.items.slice().sort((x,y)=>Number(x.part)-Number(y.part)):[];
        if(!/^\d{1,5}$/.test(seriesCode)||!sourceTitle||items.length<2||items.length>100)continue;
        let series=await db1(env,"SELECT * FROM series WHERE code=?",[seriesCode]);
        const cleanTitle=value=>String(value||"").replace(/^[🎬📺🎞️🍿\s]+/u,"").replace(/^kino\s*nomi\s*[:：]?\s*/i,"").trim();
        let finalTitle=cleanTitle(sourceTitle)||sourceTitle;
        if(series){
          const oldClean=cleanTitle(series.title);
          const oldNorm=normalizeSearchValue(oldClean).replace(/^kino nomi\s+/,"");
          const newNorm=normalizeSearchValue(finalTitle).replace(/^kino nomi\s+/,"");
          if(oldNorm&&newNorm&&oldNorm!==newNorm)finalTitle=oldClean||finalTitle;
          await dbRun(env,"UPDATE series SET title=? WHERE id=?",[finalTitle,series.id]);
        }else{
          await dbRun(env,"INSERT INTO series(code,title,prime_only,created_at) VALUES(?,?,0,?)",[seriesCode,finalTitle,now()]);
          series=await db1(env,"SELECT * FROM series WHERE code=?",[seriesCode]);
        }
        if(!series)continue;
        const codes=[...new Set(items.map(x=>String(x.source_code||x.code||"")).filter(x=>/^\d{1,5}$/.test(x)))];
        if(!codes.length)continue;
        const marks=codes.map(()=>"?").join(",");
        stage="load_existing_episodes";
        const titleKey=normalizeSearchValue(finalTitle);
        const oldEpisodesRaw=await dbAll(env,"SELECT e.*,s.id AS old_series_id,s.code AS old_series_code,s.title AS old_series_title FROM series_episodes e JOIN series s ON s.id=e.series_id WHERE s.id=? OR COALESCE(e.code,s.code) IN ("+marks+") ORDER BY e.storage_message_id,e.id",[series.id,...codes]);
        const oldEpisodes=oldEpisodesRaw.filter(row=>Number(row.old_series_id)===Number(series.id)||normalizeSearchValue(row.title||row.old_series_title||"")===titleKey);
        stage="load_existing_movies";
        const oldMoviesRaw=await dbAll(env,"SELECT * FROM movies WHERE code IN ("+marks+") ORDER BY id",codes);
        const oldMovies=oldMoviesRaw.filter(row=>normalizeSearchValue(row.title||"")===titleKey);
        const byEpisodeCode=new Map(),byMovieCode=new Map();
        for(const row of oldEpisodes){const key=String(row.code||row.old_series_code||"");if(!byEpisodeCode.has(key))byEpisodeCode.set(key,[]);byEpisodeCode.get(key).push(row);}
        for(const row of oldMovies){const key=String(row.code);if(!byMovieCode.has(key))byMovieCode.set(key,[]);byMovieCode.get(key).push(row);}
        const usedEpisodes=new Set(),usedMovies=new Set(),chosen=[];
        for(const item of items){
          const code=String(item.source_code||item.code),displayCode=String(item.code||code),part=Number(item.part);
          const eps=byEpisodeCode.get(code)||[];
          const movie=(byMovieCode.get(code)||[]).find(x=>!usedMovies.has(Number(x.id)))||null;
          const currentSeriesEpisodes=oldEpisodes.filter(x=>Number(x.old_series_id)===Number(series.id));
          const sourceId=Number(item.source_id)||0;
          let existing=sourceId?oldEpisodes.find(x=>!usedEpisodes.has(Number(x.id))&&Number(x.source_message_id)===sourceId):null;
          if(!existing)existing=Number.isInteger(part)?currentSeriesEpisodes.find(x=>!usedEpisodes.has(Number(x.id))&&!x.source_message_id&&Number(x.episode_no)===part):null;
          if(!existing)existing=Number.isInteger(part)?eps.find(x=>!usedEpisodes.has(Number(x.id))&&!x.source_message_id&&Number(x.episode_no)===part):null;
          const existingHasMedia=!!(existing&&(existing.file_id||existing.link_url));
          const movieHasMedia=!!(movie&&(movie.file_id||movie.link_url));
          if(existing){
            usedEpisodes.add(Number(existing.id));
            const useMovie=!existingHasMedia&&movieHasMedia;
            const duplicateMovie=existingHasMedia&&movieHasMedia&&(
              (existing.file_id&&movie.file_id&&existing.file_id===movie.file_id)||
              (existing.storage_chat_id&&movie.storage_chat_id&&String(existing.storage_chat_id)===String(movie.storage_chat_id)&&Number(existing.storage_message_id)===Number(movie.storage_message_id))
            );
            if(useMovie||duplicateMovie)usedMovies.add(Number(movie.id));
            chosen.push({item,existing,movie:(useMovie||duplicateMovie)?movie:null,code,displayCode,part,deleteMovie:(useMovie||duplicateMovie)?movie:null});
          }else if(movie){
            usedMovies.add(Number(movie.id));
            chosen.push({item,movie,code,displayCode,part});
          }else{
            chosen.push({item,code,displayCode,part});
          }
        }
        const statements=[];
        for(const row of chosen.filter(x=>x.existing)){
          statements.push(env.DB.prepare("UPDATE series_episodes SET episode_no=-id WHERE id=?").bind(row.existing.id));
        }
        for(const row of chosen){
          const item=row.item,part=Number(row.part)||1,epCode=String(row.displayCode||row.code),sourceId=Number(item.source_id)||null;
          if(row.existing){
            const old=row.existing,media=row.movie;
            statements.push(env.DB.prepare("UPDATE series_episodes SET series_id=?,episode_no=?,code=?,source_message_id=?,title=?,file_id=CASE WHEN file_id IS NULL OR file_id='' THEN ? ELSE file_id END,link_url=CASE WHEN link_url IS NULL OR link_url='' THEN ? ELSE link_url END,storage_chat_id=CASE WHEN storage_chat_id IS NULL OR storage_chat_id='' THEN ? ELSE storage_chat_id END,storage_message_id=CASE WHEN storage_message_id IS NULL THEN ? ELSE storage_message_id END,views=MAX(views,?) WHERE id=?").bind(series.id,part,epCode,sourceId,finalTitle,media?media.file_id:null,media?media.link_url:null,media?media.storage_chat_id:null,media?media.storage_message_id:null,media?Number(media.views||0):0,old.id));
            if(row.deleteMovie)statements.push(env.DB.prepare("DELETE FROM movies WHERE id=?").bind(row.deleteMovie.id));
            records.push({source_message_id:sourceId,code:epCode,series_code:seriesCode,part,total:Number(item.total)||items.length,title:finalTitle,storage_chat_id:old.storage_chat_id||(media&&media.storage_chat_id)||null,storage_message_id:old.storage_message_id||(media&&media.storage_message_id)||null});
            migrated++;
          }else if(row.movie){
            const m=row.movie;
            statements.push(env.DB.prepare("INSERT INTO series_episodes(series_id,episode_no,code,source_message_id,title,file_id,link_url,storage_chat_id,storage_message_id,views,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").bind(series.id,part,epCode,sourceId,finalTitle,m.file_id,m.link_url,m.storage_chat_id,m.storage_message_id,m.views,m.created_at));
            statements.push(env.DB.prepare("DELETE FROM movies WHERE id=?").bind(m.id));
            records.push({source_message_id:sourceId,code:epCode,series_code:seriesCode,part,total:Number(item.total)||items.length,title:finalTitle,storage_chat_id:m.storage_chat_id,storage_message_id:m.storage_message_id});
            migrated++;
          }else{
            statements.push(env.DB.prepare("INSERT INTO series_episodes(series_id,episode_no,code,source_message_id,title,file_id,link_url,storage_chat_id,storage_message_id,views,created_at) VALUES(?,?,?,?,?,NULL,NULL,NULL,NULL,0,?) ON CONFLICT(series_id,episode_no) DO UPDATE SET code=excluded.code,source_message_id=excluded.source_message_id,title=excluded.title").bind(series.id,part,epCode,sourceId,finalTitle,now()));
            records.push({source_message_id:sourceId,code:epCode,series_code:seriesCode,part,total:Number(item.total)||items.length,title:finalTitle,storage_chat_id:null,storage_message_id:null});
            placeholders++;
          }
        }
        stage="batch_write";
        if(statements.length)await env.DB.batch(statements);
        stage="cleanup_old_series";
        const oldSeriesIds=[...new Set(oldEpisodes.map(x=>Number(x.old_series_id)).filter(x=>x&&x!==Number(series.id)))];
        for(const oldId of oldSeriesIds)await dbRun(env,"DELETE FROM series WHERE id=? AND NOT EXISTS (SELECT 1 FROM series_episodes WHERE series_id=?)",[oldId,oldId]);
        created++;
      }
      return json({ok:true,groups:created,migrated,placeholders,records});
      }catch(error){
       const message=String(error&&error.message||error||"unknown error");
       const stack=String(error&&error.stack||"").slice(0,2500);
       console.error("migrate_series failed",stage,currentSeriesCode,message,stack);
       return json({ok:false,error:message,stage,series_code:currentSeriesCode,stack},500);
      }
    }
    if(body.action==="archive_index"){
      const target=String(await appSetting(env,"server_channel_id")||"-1005854967072");
      const movieRows=await dbAll(env,"SELECT DISTINCT code,title FROM movies WHERE storage_chat_id=? AND storage_message_id IS NOT NULL",[target]);
      const seriesRows=await dbAll(env,"SELECT DISTINCT COALESCE(e.code,s.code) AS code,e.episode_no FROM series s JOIN series_episodes e ON e.series_id=s.id WHERE e.storage_chat_id=? AND e.storage_message_id IS NOT NULL",[target]);
      const seriesCodeRows=await dbAll(env,"SELECT DISTINCT s.code FROM series s JOIN series_episodes e ON e.series_id=s.id WHERE e.storage_chat_id=? AND e.storage_message_id IS NOT NULL",[target]);
      return json({ok:true,movie_codes:movieRows.map(x=>String(x.code)),movie_items:movieRows.map(x=>({code:String(x.code),title:String(x.title||"")})),series_codes:seriesCodeRows.map(x=>String(x.code)),series_episodes:seriesRows.map(x=>({code:String(x.code),episode_no:Number(x.episode_no)}))});
    }
    if(body.action==="revoke_token"){
      await dbRun(env,"DELETE FROM import_access_tokens WHERE token=?",[importToken]);
      return json({ok:true});
    }
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS import_runtime_state (key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL)").run();
    if(body.key!=="runtime")return json({ok:false},400);
    if(body.action==="get"){
      const row=await db1(env,"SELECT value FROM import_runtime_state WHERE key='runtime'");
      return json({ok:true,value:row?row.value:null});
    }
    if(body.action==="set"){
      if(typeof body.value!=="string"||body.value.length>1000000)return json({ok:false,error:"runtime_state_too_large",length:typeof body.value==="string"?body.value.length:null},413);
      try{
       await dbRun(env,"INSERT INTO import_runtime_state(key,value,updated_at) VALUES('runtime',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",[body.value,now()]);
       return json({ok:true,length:body.value.length});
      }catch(error){
       console.error("import runtime D1 write failed",String(error&&error.message||error),String(error&&error.stack||"").slice(0,3000));
       return json({ok:false,error:String(error&&error.message||error||"D1 write failed"),length:body.value.length},500);
      }
    }
    if(body.action==="delete"){
      await dbRun(env,"DELETE FROM import_runtime_state WHERE key='runtime'");
      return json({ok:true});
    }
    return json({ok:false},400);
   }


   if(url.pathname==="/importer"&&request.method==="GET"){
    const token=url.searchParams.get("token")||"";
    const access=await db1(env,"SELECT user_id FROM import_access_tokens WHERE token=? AND datetime(expires_at)>datetime('now')",[token]);
    if(!access)return new Response("Import link eskirgan yoki noto'g'ri. Botdagi import tugmasidan qayta oching.",{status:403,headers:{"content-type":"text/plain; charset=utf-8"}});
    const admin=await db1(env,"SELECT user_id FROM admins WHERE user_id=? AND lower(COALESCE(username,''))='omono_v'",[access.user_id]);
    if(!admin)return new Response("Faqat superadmin uchun.",{status:403});
    const destination="https://kinocinema-importer.onrender.com/login#token="+encodeURIComponent(token);
    return Response.redirect(destination,302);
   }
   if(url.pathname==="/importer/config"&&request.method==="GET"){
    const token=url.searchParams.get("token")||"";
    const access=await db1(env,"SELECT user_id FROM import_access_tokens WHERE token=? AND datetime(expires_at)>datetime('now')",[token]);
    if(!access)return json({ok:false,error:"Import link eskirgan. Botdagi tugmadan qayta oching."},403);
    const admin=await db1(env,"SELECT user_id FROM admins WHERE user_id=? AND lower(COALESCE(username,''))='omono_v'",[access.user_id]);
    if(!admin)return json({ok:false,error:"Faqat superadmin import qilishi mumkin."},403);
    const target=await appSetting(env,"server_channel_id");
    if(!target)return json({ok:false,error:"Kino server kanal sozlanmagan."},400);
    try{
      const me=await api(env,"getMe",{});
      const member=await api(env,"getChatMember",{chat_id:target,user_id:me.id});
      if(member.status!=="administrator"&&member.status!=="creator")return json({ok:false,error:"KinoCinema bot server kanalda administrator emas."},400);
      if(member.status!=="creator"&&member.can_post_messages!==true)return json({ok:false,error:"Botga server kanalda Post Messages ruxsatini bering."},400);
      const info=await api(env,"getWebhookInfo",{});
      if(!(info.allowed_updates||[]).includes("channel_post")||!(info.allowed_updates||[]).includes("edited_channel_post")){
        await api(env,"setWebhook",{url:"https://kinocinema-bot.omonovorg.workers.dev/telegram/webhook",secret_token:env.WEBHOOK_SECRET,allowed_updates:["message","callback_query","channel_post","edited_channel_post"],drop_pending_updates:false});
      }
      await setAppSetting(env,"channel_post_webhook_enabled","1");
      return json({ok:true,source_channel_id:"-1003863001827",target_channel_id:String(target),target_title:await appSetting(env,"server_channel_title")||"KINO SERVER"});
    }catch(e){return json({ok:false,error:"Server kanal tekshiruvi xatosi: "+String(e.message||e)},400);}
   }
  
  try {
   if (url.pathname === "/diagnostics" && request.method === "GET") {
    if (!env.SETUP_KEY || url.searchParams.get("key") !== env.SETUP_KEY) return json({ok:false,error:"Unauthorized"},401);
    const hook = await api(env,"getWebhookInfo",{});
    return json({ok:true,webhook:hook});
   }
   if (url.pathname === "/health") {
    if (!env.BOT_TOKEN || !env.DB) return json({ok:false,configured:false,missing:!env.BOT_TOKEN?"BOT_TOKEN Secret":"D1 binding"},503);
    const me = await api(env,"getMe",{});
  const counts = {};
    for (const t of ["users","movies","admins","channels","cards","payments","referrals","orders","prime_prices"]) counts[t] = (await db1(env,"SELECT COUNT(*) n FROM "+t)).n;
    return json({ok:true,bot:me.username,database:"connected",counts});
   }
   if (url.pathname === "/rollback" && request.method === "GET") {
    if (!env.BOT_TOKEN || !env.SETUP_KEY) return json({ok:false,error:"Secrets missing"},503);
    if (url.searchParams.get("key") !== env.SETUP_KEY) return json({ok:false,error:"Unauthorized"},401);
    const webhook = "https://kino-bot-3-igfv.onrender.com/telegram/webhook";
    await api(env,"setWebhook",{url:webhook,allowed_updates:["message","callback_query"],drop_pending_updates:false});
    await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('webhook_setup_done','0') ON CONFLICT(key) DO UPDATE SET value='0'");
    return json({ok:true,rolled_back:true,webhook});
   }
   if (url.pathname === "/setup" && request.method === "GET") {
    if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET || !env.SETUP_KEY) return json({ok:false,error:"Secrets missing"},503);
    if (url.searchParams.get("key") !== env.SETUP_KEY) return json({ok:false,error:"Unauthorized"},401);
    const done = await db1(env,"SELECT value FROM app_settings WHERE key='webhook_setup_done'");
    if (done && done.value==="1") return json({ok:true,already_configured:true});
    const me = await api(env,"getMe",{});
    const webhook = url.origin+"/telegram/webhook";
    await api(env,"setWebhook",{url:webhook,secret_token:env.WEBHOOK_SECRET,allowed_updates:["message","callback_query"],drop_pending_updates:false});
    await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('webhook_setup_done','1') ON CONFLICT(key) DO UPDATE SET value='1'");
    return json({ok:true,bot:me.username,webhook,configured:true});
   }
   if(url.pathname==="/enable-channel-import"&&request.method==="GET"){
    if(!env.IMPORT_SETUP_KEY||url.searchParams.get("key")!==env.IMPORT_SETUP_KEY)return json({ok:false,error:"Unauthorized"},401);
    const enabled=await db1(env,"SELECT value FROM app_settings WHERE key='channel_post_webhook_enabled'");
    if(enabled&&enabled.value==="1")return json({ok:true,already_enabled:true});
    const webhook=url.origin+"/telegram/webhook";
    await api(env,"setWebhook",{url:webhook,secret_token:env.WEBHOOK_SECRET,allowed_updates:["message","callback_query","channel_post","edited_channel_post"],drop_pending_updates:false});
    const info=await api(env,"getWebhookInfo",{});
    await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('channel_post_webhook_enabled','1') ON CONFLICT(key) DO UPDATE SET value='1'");
    await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('webhook_info',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify({url:webhook,...info,configured_at:now()})]);
    return json({ok:true,webhook,allowed_updates:info.allowed_updates,pending_update_count:info.pending_update_count});
   }
   if (url.pathname === "/telegram/webhook" && request.method === "POST") {
    if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET || !env.DB) return new Response("Not configured",{status:503});
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token")!==env.WEBHOOK_SECRET) return new Response("Forbidden",{status:403});
    await update(env,await request.json());
    return new Response("OK");
   }
   if (url.pathname==="/" || url.pathname==="/healthz") return new Response("KinoCinema Worker is online",{status:200});
   return new Response("Not Found",{status:404});
  } catch(e) {
   console.error("KinoCinema:",e && e.stack ? e.stack : String(e));
   return json({ok:false,error:"Internal error"},500);
  }
 },
 async scheduled(controller, env, ctx) {
  await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('import_cron_last_run',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[now()]);
const captionQueueRaw=await appSetting(env,"catalog_caption_update_queue");
  if(captionQueueRaw){
   let captionQueue=[];
   try{captionQueue=JSON.parse(captionQueueRaw);}catch(e){console.error("Catalog caption queue is invalid",String(e&&e.message||e));}
   const batch=Array.isArray(captionQueue)?captionQueue.slice(0,10):[];
   const remaining=Array.isArray(captionQueue)?captionQueue.slice(10):[];
   let edited=0,failed=[];
   for(const item of batch){
    try{
     await api(env,"editMessageCaption",{chat_id:"-1005854967072",message_id:Number(item.message_id),caption:String(item.caption||"").slice(0,1024),parse_mode:"HTML"});
     edited++;
    }catch(e){failed.push({message_id:Number(item.message_id),error:String(e&&e.message||e).slice(0,200)});}
   }
   const next=remaining.concat(failed.map(x=>batch.find(y=>Number(y.message_id)===x.message_id)).filter(Boolean));
   if(next.length)await setAppSetting(env,"catalog_caption_update_queue",JSON.stringify(next));
   else await dbRun(env,"DELETE FROM app_settings WHERE key='catalog_caption_update_queue'");
   await setAppSetting(env,"catalog_caption_update_result",JSON.stringify({edited,failed:failed.length,remaining:next.length,at:now(),errors:failed}));
  }


  const me = await api(env,"getMe",{});
  const movieRestoreRaw=await appSetting(env,"catalog_movie_restore_request");
  if(movieRestoreRaw){
   try{
    const restore=JSON.parse(movieRestoreRaw);
    const forwarded=await api(env,"forwardMessage",{chat_id:2109569429,from_chat_id:String(restore.source_chat_id||"-1005854967072"),message_id:Number(restore.source_message_id)});
    const media=forwarded.video||forwarded.document;
    if(!media||!media.file_id)throw new Error("Forwarded archive post has no video file_id");
    const existing=await db1(env,"SELECT id FROM movies WHERE code=?",[String(restore.code)]);
    if(existing){
     await dbRun(env,"UPDATE movies SET title=?,file_id=?,link_url=NULL,storage_chat_id=?,storage_message_id=?,created_at=? WHERE id=?",[String(restore.title),media.file_id,String(restore.source_chat_id||"-1005854967072"),Number(restore.source_message_id),now(),existing.id]);
    }else{
     await dbRun(env,"INSERT INTO movies(code,title,file_id,link_url,prime_only,views,added_by,created_at,storage_chat_id,storage_message_id) VALUES(?,?,?,NULL,0,0,?,?,?,?)",[String(restore.code),String(restore.title),media.file_id,2109569429,now(),String(restore.source_chat_id||"-1005854967072"),Number(restore.source_message_id)]);
    }
    try{await api(env,"deleteMessage",{chat_id:2109569429,message_id:forwarded.message_id});}catch(e){console.error("Temporary restore forward cleanup failed",String(e&&e.message||e));}
    await setAppSetting(env,"catalog_movie_restore_result",JSON.stringify({ok:true,code:String(restore.code),title:String(restore.title),message_id:Number(restore.source_message_id),restored_at:now()}));
    await dbRun(env,"DELETE FROM app_settings WHERE key='catalog_movie_restore_request'");
   }catch(e){
    await setAppSetting(env,"catalog_movie_restore_result",JSON.stringify({ok:false,error:String(e&&e.message||e).slice(0,500),at:now()}));
    console.error("Catalog movie restore failed",String(e&&e.message||e));
   }
  }
const sourceProbe=await appSetting(env,"source_channel_bot_probe_request");
  if(sourceProbe==="1"){
   let result;
   try{
    const sourceChat=await api(env,"getChat",{chat_id:"-1003863001827"});
    const member=await api(env,"getChatMember",{chat_id:"-1003863001827",user_id:me.id});
    result={ok:true,chat_id:sourceChat.id,title:sourceChat.title||"",member_status:member.status,can_read_history:member.status==="administrator"||member.status==="creator"||member.status==="member"};
   }catch(e){result={ok:false,error:String(e&&e.message||e)};}
   await setAppSetting(env,"source_channel_bot_probe_result",JSON.stringify({...result,checked_at:now()}));
   await dbRun(env,"DELETE FROM app_settings WHERE key='source_channel_bot_probe_request'");
  }

  const webhook = "https://kinocinema-bot.omonovorg.workers.dev/telegram/webhook";
  let info = await api(env,"getWebhookInfo",{});
  if(info.url!==webhook||!(info.allowed_updates||[]).includes("channel_post")){
    await api(env,"setWebhook",{url:webhook,secret_token:env.WEBHOOK_SECRET,allowed_updates:["message","callback_query","channel_post","edited_channel_post"],drop_pending_updates:false});
    info = await api(env,"getWebhookInfo",{});
  }
  await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('webhook_setup_done','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('webhook_info',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify({bot:me.username,...info,configured_at:now()})]);
    const cleanupRequest=await appSetting(env,"import_archive_delete_request");
    if(cleanupRequest){
     const ids=cleanupRequest.split(",").map(x=>Number(x.trim())).filter(x=>Number.isSafeInteger(x)&&x>0).slice(0,10);
     let deleted=0,failed=0;
     for(const messageId of ids){
      try{await api(env,"deleteMessage",{chat_id:"-1005854967072",message_id:messageId});deleted++;}
      catch(e){failed++;console.error("Archive duplicate delete failed",messageId,String(e&&e.message||e));}
     }
     if(failed===0)await dbRun(env,"DELETE FROM app_settings WHERE key='import_archive_delete_request'");
     await setAppSetting(env,"import_archive_delete_result",JSON.stringify({ids,deleted,failed,at:now()}));
    }

  const activeToken=await db1(env,"SELECT token FROM import_access_tokens WHERE user_id=2109569429 AND datetime(expires_at)>datetime('now') ORDER BY created_at DESC LIMIT 1");
  if(!activeToken){
   try{
    await dbRun(env,"DELETE FROM import_access_tokens WHERE datetime(expires_at)<=datetime('now')");
   }catch(e){console.error("Expired importer token cleanup failed:",String(e&&e.message||e));}
  }
  if(activeToken&&env.IMPORT_SERVICE_URL){
   try{
    const renewedExpiry=new Date(Date.now()+30*24*60*60*1000).toISOString();
    await dbRun(env,"UPDATE import_access_tokens SET expires_at=? WHERE token=?",[renewedExpiry,activeToken.token]);
    const statusResponse=await fetch(String(env.IMPORT_SERVICE_URL)+"/bridge/status",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":activeToken.token},body:"{}"});
    const importState=await statusResponse.json();
    const resetRequest=await appSetting(env,"import_series_repair_reset");
    if(resetRequest==="1"){
     const resetResponse=await fetch(String(env.IMPORT_SERVICE_URL)+"/bridge/reset-series-repair",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":activeToken.token},body:"{}"});
     const resetResult=await resetResponse.json().catch(()=>({}));
     if(!resetResponse.ok)throw new Error("Serial repair reset: "+String(resetResult.detail||resetResponse.status));
     await dbRun(env,"DELETE FROM app_settings WHERE key='import_series_repair_reset'");
     const nl=String.fromCharCode(10);
     await api(env,"sendMessage",{chat_id:2109569429,text:"🔁 SERIAL TARTIBI QAYTA HISOBLANDI"+nl+nl+"📺 Guruhlar: "+num(resetResult.groups_total)+nl+"📦 Arxivda topilgan original postlar: "+num(resetResult.already_in_archive)+nl+"📥 Qayta yuklanadigan videolar: "+num(resetResult.remaining)+nl+nl+"Har bir serial endi manba xabar tartibi bo‘yicha tuzatiladi: 1-qism — asosiy kod, keyingilari /1, /2 va hokazo."});
     return;
    }
    const inspectionRequest=await appSetting(env,"import_inspection_request");
    if(inspectionRequest){
     const ids=inspectionRequest.split(",").map(x=>Number(x.trim())).filter(x=>Number.isSafeInteger(x)&&x>0).slice(0,10);
     if(ids.length){
      const inspectionResponse=await fetch(String(env.IMPORT_SERVICE_URL)+"/bridge/inspect-target-messages",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":activeToken.token},body:JSON.stringify({message_ids:ids})});
      if(inspectionResponse.ok)await dbRun(env,"DELETE FROM app_settings WHERE key='import_inspection_request'");
     }else await dbRun(env,"DELETE FROM app_settings WHERE key='import_inspection_request'");
    }

    if(importState.status==="importing"&&(!importState.series_repair||!importState.series_repair.complete)){
     const nl=String.fromCharCode(10);
     let repaired=null;
     for(let repairPass=0;repairPass<2;repairPass++){
      const repairResponse=await fetch(String(env.IMPORT_SERVICE_URL)+"/bridge/repair-series",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":activeToken.token},body:"{}"});
      repaired=await repairResponse.json().catch(()=>({}));
      if(!repairResponse.ok)throw new Error("Serial migratsiyasi: "+String(repaired.detail||repairResponse.status));
      if(repaired.complete)break;
     }
     if(repaired&&repaired.complete){
      await api(env,"sendMessage",{chat_id:2109569429,text:"✅ SERIAL BAZASI TUZATILDI"+nl+nl+"📺 Serial guruhlari: "+num(repaired.groups_total)+nl+"🎞 Bazaga bog‘langan qismlar: "+num(repaired.migrated)+nl+"⏳ Video topilmagan qismlar: "+num(repaired.placeholders)+nl+"📝 Server caption yangilandi: "+num(repaired.captions_edited)+nl+"⚠️ Caption tahrir xatolari: "+num(repaired.caption_edit_errors)+nl+nl+"Import keyingi daqiqadan avtomatik davom etadi."});
     }else{
      if(repaired&&Number(repaired.groups_done||0)%15===0)await api(env,"sendMessage",{chat_id:2109569429,text:"🧹 Serial bazasi tuzatilmoqda: "+num(repaired.groups_done)+"/"+num(repaired.groups_total)+" guruh."});
      return;
     }
    }
    const response=await fetch(String(env.IMPORT_SERVICE_URL).replace(/\/+$/,"")+"/bridge/tick",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":activeToken.token},body:"{}"});
    const result=await response.json();
    if(result.status==="ready"){
     const runKey=activeToken.token+":"+String(result.sync_run||0);
     const notified=await appSetting(env,"import_last_notified_run");
     if(notified!==runKey){
      await api(env,"sendMessage",{chat_id:2109569429,text:"✅ KINO SERVER YANGILANDI\n\n📥 Yangi ko‘chirildi: "+num(result.copied)+"\n⏭ Oldindan serverda bor edi: "+num(result.already_imported)+"\n❌ Xatolar: "+num(result.failed)+"\n🎞 Manbada jami kodli video: "+num(result.total)+"\n📺 Serial guruhlari: "+num(result.series)+"\n⚠️ Kodi topilmagan: "+num(result.missing_code)+"\n\n🔐 Telegram sessiyasi shifrlangan holda saqlanib qoldi. Yangi postlar uchun botdagi «Yangi kinolarni serverga yuklash» tugmasini bosing."});
      await setAppSetting(env,"import_last_notified_run",runKey);
     }
    }else if(result.status==="failed"){
     const notified=await appSetting(env,"import_last_notified_token");
     if(notified!==activeToken.token){
      await api(env,"sendMessage",{chat_id:2109569429,text:"❌ KINO IMPORT TO‘XTADI\n\n"+String(result.error||"Manba kanalni tekshiring.")});
      await setAppSetting(env,"import_last_notified_token",activeToken.token);
     }
    }else if(result.status==="importing"&&Number(result.copied_this_tick)>0&&Math.floor(Number(result.copied)/100)>Math.floor((Number(result.copied)-Number(result.copied_this_tick))/100)){
     await api(env,"sendMessage",{chat_id:2109569429,text:"📥 Kino import davom etmoqda: "+num(result.copied)+" / "+num(result.total)+"\n📺 Serial guruhlari: "+num(result.series)+"\n❌ Xatolar: "+num(result.failed)});
    }
   }catch(e){console.error("Importer tick failed:",String(e&&e.message||e));}
  }
  console.log("KinoCinema channel_post webhook enabled:",webhook);
 }
};

const IMPORTER_HTML = "<!doctype html>\n<html lang=\"uz\">\n<head>\n<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover\">\n<title>KinoCinema — Import</title>\n<style>\n:root{color-scheme:dark;--bg:#090d18;--panel:#111a2b;--panel2:#162238;--line:#293852;--text:#eef4ff;--muted:#9fb0ca;--blue:#3478f6;--green:#1b9c68;--red:#c94354;--amber:#d99828}\n*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 10% 0%,#142744 0,transparent 34%),var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,\"Segoe UI\",sans-serif;padding:18px 14px 40px}\nmain{max-width:720px;margin:0 auto}.head{display:flex;align-items:center;gap:12px;margin:4px 0 18px}.logo{width:45px;height:45px;border-radius:14px;background:linear-gradient(135deg,#3679fb,#16a16b);display:grid;place-items:center;font-size:23px}.head h1{font-size:20px;margin:0}.head p{margin:2px 0;color:var(--muted);font-size:12px}\n.card{background:linear-gradient(180deg,#142036,#101828);border:1px solid var(--line);border-radius:17px;padding:16px;margin:12px 0;box-shadow:0 12px 35px #0003}\nh2{font-size:16px;margin:0 0 11px}p{margin:7px 0}.muted{color:var(--muted);font-size:13px}.small{font-size:12px;color:var(--muted)}label{display:block;font-size:13px;color:#c6d4e8;margin:10px 0 5px}\ninput{width:100%;background:#091221;border:1px solid #344765;color:var(--text);padding:12px 13px;border-radius:11px;font-size:15px;outline:none}input:focus{border-color:#5791ff}\n.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.btn{border:0;border-radius:11px;padding:12px 14px;font-size:14px;font-weight:700;color:white;background:var(--blue);width:100%;margin-top:10px;cursor:pointer}.btn.green{background:var(--green)}.btn.red{background:var(--red)}.btn.soft{background:#2a3c59}.btn:disabled{opacity:.45;cursor:not-allowed}\n.row{display:flex;align-items:center;gap:10px}.row>*{flex:1}.status{padding:11px 13px;border:1px solid #324460;background:#0b1423;border-radius:11px;margin-top:10px;font-size:13px;white-space:pre-wrap;word-break:break-word}\n.qrwrap{display:flex;justify-content:center;align-items:center;background:#fff;border-radius:14px;min-height:276px;padding:8px;margin:12px auto;max-width:292px}.qrwrap canvas{max-width:100%;height:auto!important}.hidden{display:none!important}\n.pill{display:inline-block;border-radius:20px;background:#223752;color:#cfe0ff;padding:3px 9px;font-size:11px}.meter{height:9px;background:#0a1322;border-radius:9px;overflow:hidden;margin:12px 0}.meter>i{display:block;height:100%;width:0;background:linear-gradient(90deg,#3478f6,#1da36c);transition:width .2s}\n.statgrid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:10px}.stat{padding:10px;border:1px solid var(--line);border-radius:11px;background:#0c1524}.stat b{display:block;font-size:19px}.stat span{font-size:11px;color:var(--muted)}\n.check{display:flex;gap:9px;align-items:flex-start;margin-top:12px;font-size:12px;color:#c8d6e8}.check input{width:17px;margin:1px 0 0}\ndetails{margin-top:10px;color:var(--muted);font-size:13px}summary{cursor:pointer;color:#cfe0ff}.danger{color:#ffb3bb}.success{color:#81e0b6}\n#askBox{position:fixed;inset:0;background:#0009;display:grid;place-items:center;padding:18px;z-index:9}#askInner{width:100%;max-width:420px;background:#121e32;border:1px solid var(--line);border-radius:16px;padding:18px}\nfooter{text-align:center;color:#7d8da7;font-size:11px;padding:16px 0}\n@media(max-width:460px){.grid{grid-template-columns:1fr}.card{padding:14px}.statgrid{grid-template-columns:repeat(3,1fr)}}\n</style>\n</head>\n<body>\n<main>\n <div class=\"head\"><div class=\"logo\">🎬</div><div><h1>KinoCinema — 1500 kino import</h1><p>Akkauntni ulang · kodlarni saqlang · seriallarni guruhlang</p></div></div>\n\n <section class=\"card\">\n  <h2>1. Telegram API ma'lumotlari</h2>\n  <p class=\"muted\">API_ID va API_HASH ni my.telegram.org saytidan oling. Ular faqat shu qurilmadagi brauzerda ishlatiladi, serverga yuborilmaydi.</p>\n  <div class=\"grid\">\n   <div><label for=\"apiId\">API_ID</label><input id=\"apiId\" inputmode=\"numeric\" placeholder=\"Masalan: 123456\"></div>\n   <div><label for=\"apiHash\">API_HASH</label><input id=\"apiHash\" autocomplete=\"off\" placeholder=\"API_HASH\"></div>\n  </div>\n  <label class=\"check\"><input type=\"checkbox\" id=\"remember\"><span>Akkaunt sessiyasini shu qurilmada saqlash. Bu fayl akkauntingizga kirish huquqini beradi; faqat shaxsiy qurilmada yoqing.</span></label>\n  <div class=\"grid\">\n   <button class=\"btn green\" id=\"qrLogin\">QR orqali ulash</button>\n   <button class=\"btn\" id=\"phoneLogin\">Telefon kodi orqali ulash</button>\n  </div>\n  <div id=\"qrPanel\" class=\"hidden\">\n   <div class=\"qrwrap\"><canvas id=\"qrCanvas\" width=\"260\" height=\"260\"></canvas></div>\n   <p class=\"muted\" style=\"text-align:center\">Telegram ilovasida: Sozlamalar → Qurilmalar → QR kod orqali ulash.</p>\n  </div>\n  <div class=\"row\">\n   <button class=\"btn soft\" id=\"resume\" disabled>Saqlangan sessiyaga ulanish</button>\n   <button class=\"btn red\" id=\"logout\" disabled>Akkauntni uzish</button>\n  </div>\n  <div class=\"status\" id=\"authStatus\">Hali akkaunt ulanmagan.</div>\n </section>\n\n <section class=\"card\">\n  <h2>2. Kanallar</h2>\n  <div class=\"statgrid\">\n   <div class=\"stat\"><span>Manba kanal</span><b style=\"font-size:13px\">Server</b><small>-1003863001827</small></div>\n   <div class=\"stat\"><span>Manba postlar</span><b id=\"sourceCount\">—</b><small>video + kod</small></div>\n   <div class=\"stat\"><span>Maqsad kanal</span><b style=\"font-size:13px\" id=\"targetName\">KINO SERVER</b><small id=\"targetId\">-1005854967072</small></div>\n  </div>\n  <button class=\"btn\" id=\"analyse\" disabled>🔎 Kanallarni tekshirish va kodlarni sanash</button>\n  <div class=\"status\" id=\"scanStatus\">Avval Telegram akkauntingizni ulang.</div>\n  <div class=\"statgrid hidden\" id=\"scanStats\">\n   <div class=\"stat\"><span>Kinolar</span><b id=\"movieCount\">0</b></div>\n   <div class=\"stat\"><span>Seriallar</span><b id=\"seriesCount\">0</b></div>\n   <div class=\"stat\"><span>Qismlar</span><b id=\"episodeCount\">0</b></div>\n  </div>\n </section>\n\n <section class=\"card\">\n  <h2>3. Import</h2>\n  <p class=\"muted\">Avval 10 ta video bilan tekshiring. Natija to'g'ri bo'lsa, qolganlarini to'liq ko'chiring. Dastur qayta ochilsa, maqsad kanaldagi “Import post ID” orqali ko'chirilganlarini taniydi va takrorlamaydi.</p>\n  <label class=\"check\"><input type=\"checkbox\" id=\"rights\"><span>Bu kanallardagi videolarni ko'chirish va server kanalida qayta joylashga ruxsatim bor.</span></label>\n  <div class=\"grid\">\n   <button class=\"btn green\" id=\"testImport\" disabled>10 ta sinov importi</button>\n   <button class=\"btn red\" id=\"fullImport\" disabled>Hammasini import qilish</button>\n  </div>\n  <div class=\"meter\"><i id=\"progressBar\"></i></div>\n  <div class=\"status\" id=\"importStatus\">Import boshlanmagan.</div>\n  <div class=\"statgrid\">\n   <div class=\"stat\"><span>Ko'chirildi</span><b id=\"doneCount\">0</b></div>\n   <div class=\"stat\"><span>Xatolar</span><b id=\"errorCount\">0</b></div>\n   <div class=\"stat\"><span>Eski postlar o'chirildi</span><b id=\"deletedCount\">0</b></div>\n  </div>\n  <button class=\"btn soft\" id=\"stopImport\" disabled>Importni to'xtatish</button>\n  <details><summary>Seriallarni qanday aniqlaydi?</summary>\n   <p>Bir xil kino kodi bilan bir nechta video topilsa, ularni bitta serial deb guruhlaydi. Qism raqami captionda bo'lsa saqlaydi, bo'lmasa postlar tartibida 1, 2, 3... deb beradi. Misol: 1427 → 1/20, 2/20, ... 20/20.</p>\n  </details>\n </section>\n <footer>Session va API_HASH serverga yuborilmaydi. Himoyalangan yoki ko'chirishga ruxsat berilmagan postlar o'tkazib yuboriladi.</footer>\n</main>\n\n<div id=\"askBox\" class=\"hidden\"><div id=\"askInner\"><h2 id=\"askTitle\">Tasdiqlash</h2><p class=\"muted\" id=\"askHelp\"></p><input id=\"askInput\" autocomplete=\"off\"><div class=\"grid\"><button class=\"btn soft\" id=\"askCancel\">Bekor</button><button class=\"btn green\" id=\"askOk\">Davom etish</button></div></div></div>\n\n<script type=\"module\">\nconst $ = (id) => document.getElementById(id);\nconst API_MODULE = \"https://esm.sh/telegram@2.26.8?target=es2022\";\nconst SESSION_MODULE = \"https://esm.sh/telegram@2.26.8/sessions?target=es2022\";\nconst QR_MODULE = \"https://esm.sh/qrcode@1.5.4?bundle&target=es2022\";\nconst accessToken = new URL(location.href).searchParams.get(\"token\") || \"\";\nconst EXPECTED_USER_ID = \"2109569429\";\nlet TelegramClient, StringSession, QRCode, client = null, config = null, sourceEntity = null, targetEntity = null, sourceItems = [], targetRecords = [], stopRequested = false, activeAsk = null;\n\nfunction status(el, text, tone) {\n const node = $(el); node.textContent = text; node.className = \"status\" + (tone ? \" \" + tone : \"\");\n}\nfunction sleep(ms){return new Promise(resolve=>setTimeout(resolve,ms));}\nfunction apiCredentials(){\n const apiId=Number($(\"apiId\").value.trim()), apiHash=$(\"apiHash\").value.trim();\n if(!Number.isSafeInteger(apiId)||apiId<=0||!apiHash)return null;\n return {apiId,apiHash};\n}\nfunction askInput(title,help,type){\n return new Promise(resolve=>{\n  activeAsk=resolve;$(\"askTitle\").textContent=title;$(\"askHelp\").textContent=help||\"\";$(\"askInput\").value=\"\";$(\"askInput\").type=type||\"text\";$(\"askBox\").classList.remove(\"hidden\");$(\"askInput\").focus();\n });\n}\nfunction closeAsk(value){$(\"askBox\").classList.add(\"hidden\");if(activeAsk){const fn=activeAsk;activeAsk=null;fn(value);}}\n$(\"askCancel\").onclick=()=>closeAsk(null);\n$(\"askOk\").onclick=()=>closeAsk($(\"askInput\").value.trim());\n$(\"askInput\").addEventListener(\"keydown\",e=>{if(e.key===\"Enter\")closeAsk($(\"askInput\").value.trim());});\n\nasync function loadLibraries(){\n if(TelegramClient&&StringSession&&QRCode)return;\n status(\"authStatus\",\"Telegram kutubxonasi yuklanmoqda…\");\n const loadPair=async providers=>{\n  let last;\n  for(const [apiUrl,sessionUrl] of providers){\n   try{\n    const [tg,sess]=await Promise.all([import(apiUrl),import(sessionUrl)]);\n    if(!tg.TelegramClient||!sess.StringSession)throw new Error(\"GramJS modullari to‘liq yuklanmadi.\");\n    return {tg,sess};\n   }catch(e){last=e;}\n  }\n  throw last||new Error(\"GramJS modullari yuklanmadi.\");\n };\n const loadOne=async urls=>{\n  let last;\n  for(const u of urls){try{return await import(u);}catch(e){last=e;}}\n  throw last||new Error(\"QR moduli yuklanmadi.\");\n };\n const [{tg,sess},qr]=await Promise.all([\n  loadPair([\n   [API_MODULE,SESSION_MODULE],\n   [\"https://cdn.jsdelivr.net/npm/telegram@2.26.8/+esm\",\"https://cdn.jsdelivr.net/npm/telegram@2.26.8/sessions/index.js/+esm\"]\n  ]),\n  loadOne([QR_MODULE,\"https://cdn.jsdelivr.net/npm/qrcode@1.5.4/+esm\"])\n ]);\n TelegramClient=tg.TelegramClient;\n StringSession=sess.StringSession;\n QRCode=qr.default||qr;\n if(!TelegramClient||!StringSession||!QRCode)throw new Error(\"GramJS yoki QR moduli yuklanmadi.\");\n}\nasync function createClient(creds, saved){\n await loadLibraries();\n const session=new StringSession(saved||\"\");\n client=new TelegramClient(session,creds.apiId,creds.apiHash,{connectionRetries:5});\n return client;\n}\nasync function afterLogin(){\n const me=await client.getMe();\n if(String(me.id)!==EXPECTED_USER_ID||(String(me.username||\"\").toLowerCase()!==\"omono_v\")){try{await client.disconnect();}catch(_){}client=null;throw new Error(\"Faqat superadmin @omono_v Telegram akkauntini ulash mumkin.\");}\n if($(\"remember\").checked){\n  localStorage.setItem(\"kinocinema_user_session\",client.session.save());\n  localStorage.setItem(\"kinocinema_api_id\",$(\"apiId\").value.trim());\n  localStorage.setItem(\"kinocinema_api_hash\",$(\"apiHash\").value.trim());\n }else{\n  localStorage.removeItem(\"kinocinema_user_session\");\n  localStorage.removeItem(\"kinocinema_api_id\");\n  localStorage.removeItem(\"kinocinema_api_hash\");\n }\n $(\"authStatus\").textContent=\"✅ Ulandi: \"+(me.firstName||\"Telegram akkaunti\")+(me.username?\" (@\"+me.username+\")\":\"\")+( $(\"remember\").checked?\". Session shu qurilmada saqlandi.\":\". Session faqat shu sahifa xotirasida.\");\n $(\"analyse\").disabled=false;$(\"logout\").disabled=false;$(\"qrPanel\").classList.add(\"hidden\");\n $(\"qrLogin\").disabled=false;$(\"phoneLogin\").disabled=false;\n}\nasync function qrLogin(){\n const creds=apiCredentials();if(!creds){status(\"authStatus\",\"API_ID va API_HASH ni to'g'ri kiriting.\",\"danger\");return;}\n $(\"qrLogin\").disabled=true;$(\"phoneLogin\").disabled=true;\n try{\n  await createClient(creds,\"\");await client.connect();\n  $(\"qrPanel\").classList.remove(\"hidden\");\n  status(\"authStatus\",\"Telegram bilan xavfsiz ulanish ochildi. QR kodni Telegram ilovasida skanerlang.\");\n  await client.signInUserWithQrCode(creds,{\n   qrCode:async ({token,expires})=>{\n    const bytes=token instanceof Uint8Array?token:new Uint8Array(token);let binary=\"\";for(const byte of bytes)binary+=String.fromCharCode(byte);const encoded=btoa(binary).replace(/\\+/g,\"-\").replace(/\\//g,\"_\").replace(/=+$/,\"\");\n    await QRCode.toCanvas($(\"qrCanvas\"),\"tg://login?token=\"+encoded,{width:260,margin:1});\n    status(\"authStatus\",\"📱 QR kod yangilandi. Telegram → Sozlamalar → Qurilmalar → QR orqali ulash. QR \"+Math.max(1,expires-Math.floor(Date.now()/1000))+\" soniya amal qiladi.\");\n   },\n   password:async hint=>await askInput(\"Telegram 2FA paroli\",hint?\"Eslatma: \"+hint:\"Ikki bosqichli himoya parolini kiriting.\",\"password\"),\n   onError:async err=>{status(\"authStatus\",\"Telegram login xatosi: \"+(err.message||String(err)),\"danger\");return false;}\n  });\n  await afterLogin();\n }catch(e){status(\"authStatus\",\"Ulanmadi: \"+(e.message||String(e)),\"danger\");$(\"qrLogin\").disabled=false;$(\"phoneLogin\").disabled=false;$(\"qrPanel\").classList.add(\"hidden\");}\n}\nasync function phoneLogin(){\n const creds=apiCredentials();if(!creds){status(\"authStatus\",\"API_ID va API_HASH ni to'g'ri kiriting.\",\"danger\");return;}\n $(\"qrLogin\").disabled=true;$(\"phoneLogin\").disabled=true;\n try{\n  await createClient(creds,\"\");\n  await client.start({\n   phoneNumber:async()=>await askInput(\"Telefon raqami\",\"Xalqaro formatda kiriting. Masalan: +998901234567\"),\n   phoneCode:async()=>await askInput(\"Telegram tasdiqlash kodi\",\"Kod Telegram ilovangizga keladi.\"),\n   password:async hint=>await askInput(\"Telegram 2FA paroli\",hint||\"Ikki bosqichli himoya paroli\",\"password\"),\n   onError:async err=>{status(\"authStatus\",\"Login xatosi: \"+(err.message||String(err)),\"danger\");return false;}\n  });\n  await afterLogin();\n }catch(e){status(\"authStatus\",\"Ulanmadi: \"+(e.message||String(e)),\"danger\");$(\"qrLogin\").disabled=false;$(\"phoneLogin\").disabled=false;}\n}\nasync function resumeSession(){\n const saved=localStorage.getItem(\"kinocinema_user_session\");\n const apiId=localStorage.getItem(\"kinocinema_api_id\"),apiHash=localStorage.getItem(\"kinocinema_api_hash\");\n if(!saved||!apiId||!apiHash){status(\"authStatus\",\"Saqlangan sessiya topilmadi. API ma'lumotlarini kiriting va QR/kod orqali ulang.\");return;}\n $(\"apiId\").value=apiId;$(\"apiHash\").value=apiHash;$(\"remember\").checked=true;\n $(\"resume\").disabled=true;\n try{await createClient({apiId:Number(apiId),apiHash},saved);await client.connect();if(!(await client.checkAuthorization()))throw new Error(\"Sessiya avtorizatsiyadan o'tmadi.\");await afterLogin();}\n catch(e){status(\"authStatus\",\"Saqlangan sessiyaga ulanish xatosi: \"+(e.message||String(e)),\"danger\");localStorage.removeItem(\"kinocinema_user_session\");$(\"resume\").disabled=false;}\n}\nasync function logout(){\n try{if(client)await client.disconnect();}catch(_){}\n client=null;localStorage.removeItem(\"kinocinema_user_session\");localStorage.removeItem(\"kinocinema_api_id\");localStorage.removeItem(\"kinocinema_api_hash\");\n $(\"authStatus\").textContent=\"Akkaunt uzildi. Saqlangan session shu qurilmadan o'chirildi.\";\n $(\"analyse\").disabled=true;$(\"testImport\").disabled=true;$(\"fullImport\").disabled=true;$(\"logout\").disabled=true;$(\"resume\").disabled=true;\n}\n\nfunction rawChannelId(botId){return String(botId).replace(/^-100/,\"\");}\nfunction findChannel(dialogs,botId){\n const raw=rawChannelId(botId);\n const d=dialogs.find(x=>x.entity&&x.entity.className===\"Channel\"&&String(x.entity.id)===raw);\n return d?d.entity:null;\n}\nfunction isVideoMessage(m){\n if(m.video)return true;\n const d=m.document;if(!d)return false;\n const mime=String(d.mimeType||d.mime_type||\"\").toLowerCase();\n const attrs=d.attributes||[];\n return mime.startsWith(\"video/\")||attrs.some(a=>String(a.className||\"\").includes(\"DocumentAttributeVideo\"));\n}\nfunction parseMessage(m){\n const text=String(m.message||m.text||\"\");\n const cm=text.match(/kino\\s*kodi\\s*[:：]?\\s*#?(\\d{1,5})(?!\\d)/i)||text.match(/(?:^|\\n)\\s*#(\\d{1,5})\\s*(?:\\n|$)/);\n if(!cm)return null;\n const code=cm[1];\n const tm=text.match(/kino\\s*nomi\\s*[:：]\\s*([^\\r\\n]+)/i);\n let title=tm?tm[1].trim():\"\";\n if(!title){\n  const line=text.split(/\\r?\\n/).map(x=>x.trim()).find(x=>x&&!/kino\\s*kodi|serial\\s*qismi|^\\s*#?\\d{1,5}\\s*$|^\\d+\\s*[-–]?\\s*qism/i.test(x));\n  title=(line||\"\").replace(/^\\d{1,3}\\s*[-–.]?\\s*qism\\s*[:：-]?\\s*/i,\"\").trim();\n }\n title=title.replace(/\\s+\\d{1,3}\\s*[-–.]?\\s*qism\\s*$/i,\"\").trim();\n if(!title)return null;\n const em=text.match(/serial\\s*qismi\\s*[:：#-]?\\s*(\\d{1,4})(?:\\s*\\/\\s*(\\d{1,4}))?/i)||text.match(/(?:^|\\s)(\\d{1,4})\\s*[-–.]?\\s*qism\\b/i)||text.match(/qism\\s*[:：#-]?\\s*(\\d{1,4})/i);\n const episode=em?Number(em[1]):null;\n const total=em&&em[2]?Number(em[2]):null;\n const sourceMarker=text.match(/import\\s*post\\s*id\\s*[:：#-]?\\s*(\\d+)/i);\n return {code,title,episode,total,sourceId:sourceMarker?Number(sourceMarker[1]):null};\n}\nasync function resolveChannels(){\n status(\"scanStatus\",\"Telegram dialoglari tekshirilmoqda…\");\n const dialogs=await client.getDialogs({limit:1000});\n sourceEntity=findChannel(dialogs,config.source_channel_id);\n targetEntity=findChannel(dialogs,config.target_channel_id);\n if(!sourceEntity)throw new Error(\"Manba kanal akkauntingiz dialoglarida topilmadi. Akkauntingiz manba kanalga a'zo ekanini tekshiring.\");\n if(!targetEntity)throw new Error(\"Maqsad server kanali akkauntingiz dialoglarida topilmadi. Akkauntingiz server kanalga admin ekanini tekshiring.\");\n const rights=targetEntity.adminRights||{};\n const canDelete=!!targetEntity.creator||!!rights.deleteMessages;\n const canPost=!!targetEntity.creator||!!rights.postMessages;\n const canEdit=!!targetEntity.creator||!!rights.editMessages;\n if(!canPost)throw new Error(\"Server kanalda akkauntingizda Post Messages huquqi ko'rinmadi.\");\n if(!canEdit)throw new Error(\"Server kanalda akkauntingizda Edit Messages huquqi yo'q. Kino kodi va serial qismi captionga yozilishi uchun shu ruxsat kerak.\");\n if(!canDelete)throw new Error(\"Server kanalda akkauntingizda Delete Messages huquqi yo'q. Eski bir xil kodli postlarni almashtirish uchun shu ruxsatni bering.\");\n return {canDelete,canEdit};\n}\nasync function scanMessages(entity,limit,kind){\n const items=[];let scanned=0,media=0,unmatched=0;\n for await(const m of client.iterMessages(entity,{reverse:true,limit})){\n  scanned++;\n  if(!isVideoMessage(m))continue;\n  media++;\n  const meta=parseMessage(m);\n  if(!meta){unmatched++;continue;}\n  items.push({message:m,meta,id:Number(m.id)});\n  if(scanned%100===0)status(\"scanStatus\",kind+\" kanali: \"+scanned+\" post tekshirildi, \"+items.length+\" kodli video topildi…\");\n }\n items.sort((a,b)=>a.id-b.id);\n return {items,scanned,media,unmatched};\n}\nlet analysed=null, canDeleteTarget=false;\nasync function analyse(){\n if(!client){status(\"scanStatus\",\"Avval akkauntni ulang.\");return;}\n $(\"analyse\").disabled=true;\n try{\n  const rights=await resolveChannels();canDeleteTarget=rights.canDelete;\n  const src=await scanMessages(sourceEntity,5000,\"Manba\");\n  const groups=new Map();for(const item of src.items){if(!groups.has(item.meta.code))groups.set(item.meta.code,[]);groups.get(item.meta.code).push(item);}\n  const serials=[...groups.values()].filter(g=>g.length>1||g.some(x=>x.meta.episode));\n  const episodes=serials.reduce((n,g)=>n+g.length,0);\n  analysed={items:src.items,groups,scanned:src.scanned,media:src.media,unmatched:src.unmatched,serialCount:serials.length,episodeCount:episodes};\n  $(\"sourceCount\").textContent=String(src.items.length);\n  $(\"movieCount\").textContent=String([...groups.values()].filter(g=>g.length===1&&!g[0].meta.episode).length);\n  $(\"seriesCount\").textContent=String(serials.length);$(\"episodeCount\").textContent=String(episodes);\n  $(\"scanStats\").classList.remove(\"hidden\");\n  $(\"scanStatus\").textContent=\"✅ Tahlil tugadi.\\nManba postlar: \"+src.scanned+\"\\nVideo postlar: \"+src.media+\"\\nKod va nomi topilgan: \"+src.items.length+\"\\nKodsiz yoki nomi aniqlanmagan: \"+src.unmatched+\"\\nBir xil kodli serial guruhlari: \"+serials.length+\"\\n\\nKodni topolmagan videolar avtomatik ko'chirilmaydi.\";\n  $(\"testImport\").disabled=src.items.length===0;$(\"fullImport\").disabled=src.items.length===0;\n }catch(e){status(\"scanStatus\",\"Tekshiruv xatosi: \"+(e.message||String(e)),\"danger\");}\n finally{$(\"analyse\").disabled=false;}\n}\nfunction delay(ms){return new Promise(r=>setTimeout(r,ms));}\nfunction floodSeconds(e){const text=String(e.errorMessage||e.message||e);const match=text.match(/FLOOD_WAIT_?(\\d+)/i);return Number(e.seconds||e.time||match?.[1]||0);}\nasync function copyOne(item,caption){\n let last;\n for(let attempt=0;attempt<3;attempt++){\n  try{\n   const copied=await client.sendMessage(targetEntity,{message:item.message});\n   if(!copied||!copied.id)throw new Error(\"Telegram nusxa xabar qaytarmadi.\");\n   const edited=await client.editMessage(targetEntity,{message:copied.id,text:caption});\n   return edited||copied;\n  }catch(e){\n   last=e;const seconds=floodSeconds(e);\n   if(seconds>0&&seconds<=900){status(\"importStatus\",\"Telegram limit qo'ydi. \"+seconds+\" soniya kutilyapti…\",\"danger\");await delay((seconds+2)*1000);continue;}\n   throw e;\n  }\n }\n throw last||new Error(\"Nusxalash amalga oshmadi.\");\n}\nasync function startImport(limit){\n if(!analysed||!client){status(\"importStatus\",\"Avval akkauntni ulang va kodlarni tekshiring.\");return;}\n if(!$(\"rights\").checked){status(\"importStatus\",\"Davom etish uchun kontentni ko'chirishga ruxsatingiz borligini tasdiqlang.\",\"danger\");return;}\n if(!confirm(limit===10?\"Manba kanalidan 10 ta videoni sinov tariqasida serverga ko'chiraymi?\":\"Manba kanalidan barcha topilgan videolarni server kanaliga ko'chiraymi?\"))return;\n stopRequested=false;$(\"stopImport\").disabled=false;$(\"testImport\").disabled=true;$(\"fullImport\").disabled=true;\n let done=0,failed=0,deleted=0,skipped=0;const total=limit?Math.min(limit,analysed.items.length):analysed.items.length;\n const targetRecords=await scanMessages(targetEntity,15000,\"Maqsad\");\n const existingByCode=new Map(),existingSourceIds=new Set();\n for(const item of targetRecords.items){\n  if(item.meta.sourceId)existingSourceIds.add(item.meta.sourceId);\n  if(!existingByCode.has(item.meta.code))existingByCode.set(item.meta.code,[]);\n  existingByCode.get(item.meta.code).push({id:item.id,sourceId:item.meta.sourceId});\n }\n const planned=analysed.items.slice(0,total);\n const grouped=new Map();for(const item of planned){if(!grouped.has(item.meta.code))grouped.set(item.meta.code,[]);grouped.get(item.meta.code).push(item);}\n const fullGroups=analysed.groups;\n let processed=0;\n try{\n  for(const [code,group] of grouped){\n   if(stopRequested)break;\n   const allSourceIds=new Set((fullGroups.get(code)||group).map(x=>x.id));\n   const fullGroup=fullGroups.get(code)||group;\n   const serial=fullGroup.length>1||fullGroup.some(x=>x.meta.episode);\n   const title=fullGroup[0].meta.title;\n   let groupFailed=false;\n   for(let index=0;index<group.length;index++){\n    if(stopRequested)break;\n    const item=group[index];\n    if(existingSourceIds.has(item.id)){skipped++;processed++;continue;}\n    const originalIndex=fullGroup.findIndex(x=>x.id===item.id);\n    const episodeNo=item.meta.episode||originalIndex+1;\n    const episodeTotal=Math.max(fullGroup.length,...fullGroup.map(x=>x.meta.total||0));\n    let caption=\"Kino nomi: \"+title+\"\\nKino kodi: #\"+code;\n    if(serial)caption+=\"\\nSerial qismi: \"+episodeNo+\"/\"+episodeTotal;\n    caption+=\"\\nImport post ID: \"+item.id;\n    try{\n     await copyOne(item,caption);\n     done++;processed++;existingSourceIds.add(item.id);\n     localStorage.setItem(\"kinocinema_import_done_\"+config.source_channel_id,JSON.stringify([...existingSourceIds].slice(-10000)));\n    }catch(e){failed++;processed++;groupFailed=true;status(\"importStatus\",\"❌ #\"+code+\" post \"+item.id+\": \"+(e.message||String(e)));}\n    $(\"doneCount\").textContent=String(done);$(\"errorCount\").textContent=String(failed);\n    $(\"progressBar\").style.width=Math.round(processed/total*100)+\"%\";\n    if(processed%5===0)status(\"importStatus\",\"Import ketmoqda: \"+processed+\"/\"+total+\"\\n✅ Ko'chirildi: \"+done+\"\\n⏭ Oldin ko'chirilgan: \"+skipped+\"\\n❌ Xato: \"+failed+\"\\n\\nSahifani yopmang.\");\n    await delay(650);\n   }\n   if(stopRequested)break;\n   const groupFullyDone=fullGroup.every(x=>existingSourceIds.has(x.id));\n   if(groupFullyDone&&!groupFailed&&canDeleteTarget){\n    const oldIds=(existingByCode.get(code)||[]).filter(x=>!allSourceIds.has(x.sourceId)).map(x=>x.id);\n    for(let i=0;i<oldIds.length;i+=100){\n     try{await client.deleteMessages(targetEntity,oldIds.slice(i,i+100),{revoke:true});deleted+=oldIds.slice(i,i+100).length;}\n     catch(e){status(\"importStatus\",\"⚠️ #\"+code+\" nusxalandi, lekin eski postni o'chirish xatosi: \"+(e.message||String(e)),\"danger\");}\n    }\n    $(\"deletedCount\").textContent=String(deleted);\n   }\n  }\n }finally{\n  $(\"stopImport\").disabled=true;$(\"testImport\").disabled=false;$(\"fullImport\").disabled=false;\n  $(\"progressBar\").style.width=Math.round(processed/total*100)+\"%\";\n  status(\"importStatus\",(stopRequested?\"⏸ Import to'xtatildi.\":\"✅ Import bosqichi yakunlandi.\")+\"\\n✅ Ko'chirildi: \"+done+\"\\n⏭ Oldin ko'chirilgan: \"+skipped+\"\\n❌ Xato: \"+failed+\"\\n🗑 Eski maqsad postlari o'chirildi: \"+deleted+\"\\n\\nDavom ettirish uchun yana import tugmasini bosishingiz mumkin.\");\n }\n}\n$(\"qrLogin\").onclick=qrLogin;$(\"phoneLogin\").onclick=phoneLogin;$(\"resume\").onclick=resumeSession;$(\"logout\").onclick=logout;$(\"analyse\").onclick=analyse;\n$(\"testImport\").onclick=()=>startImport(10);$(\"fullImport\").onclick=()=>startImport(0);$(\"stopImport\").onclick=()=>{stopRequested=true;status(\"importStatus\",\"To'xtatish so'rovi yuborildi. Joriy post tugagach import to'xtaydi.\");};\n$(\"remember\").addEventListener(\"change\",()=>{if(!$(\"remember\").checked){localStorage.removeItem(\"kinocinema_user_session\");localStorage.removeItem(\"kinocinema_api_id\");localStorage.removeItem(\"kinocinema_api_hash\");}});\n(async()=>{\n try{\n  if(!accessToken)throw new Error(\"Import havolasi topilmadi. Botdagi import tugmasidan qayta oching.\");\n  const response=await fetch(\"/importer/config?token=\"+encodeURIComponent(accessToken),{cache:\"no-store\"});\n  const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.error||\"Import ruxsati tasdiqlanmadi.\");\n  config=data;$(\"targetId\").textContent=data.target_channel_id;$(\"targetName\").textContent=data.target_title||\"KINO SERVER\";\n  const saved=localStorage.getItem(\"kinocinema_user_session\");\n  if(saved&&localStorage.getItem(\"kinocinema_api_id\")&&localStorage.getItem(\"kinocinema_api_hash\")){$(\"resume\").disabled=false;}\n  status(\"authStatus\",\"Import oynasi tayyor. API_ID va API_HASH ni kiriting, keyin QR yoki telefon kodi bilan ulang.\",\"success\");\n }catch(e){status(\"authStatus\",\"❌ \"+(e.message||String(e)),\"danger\");$(\"qrLogin\").disabled=true;$(\"phoneLogin\").disabled=true;}\n})();\n</script>\n</body></html>";
function json(x,status){return new Response(JSON.stringify(x),{status:status||200,headers:{"content-type":"application/json","cache-control":"no-store"}});}
function stmt(env,sql,p){const s=env.DB.prepare(sql);return p&&p.length?s.bind(...p):s;}
async function db1(env,sql,p){return stmt(env,sql,p||[]).first();}
async function dbAll(env,sql,p){const r=await stmt(env,sql,p||[]).all();return r.results||[];}
async function dbRun(env,sql,p){return stmt(env,sql,p||[]).run();}

async function nextMovieCode(env){
 const nextSql="INSERT INTO app_settings(key,value) VALUES('movie_code_sequence',CAST((SELECT COALESCE(MAX(CAST(code AS INTEGER)),0)+1 FROM (SELECT code FROM movies WHERE code NOT LIKE '%/%' AND code NOT GLOB '*[^0-9]*' UNION ALL SELECT code FROM series WHERE code NOT LIKE '%/%' AND code NOT GLOB '*[^0-9]*')) AS TEXT)) ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(app_settings.value AS INTEGER),(SELECT COALESCE(MAX(CAST(code AS INTEGER)),0) FROM (SELECT code FROM movies WHERE code NOT LIKE '%/%' AND code NOT GLOB '*[^0-9]*' UNION ALL SELECT code FROM series WHERE code NOT LIKE '%/%' AND code NOT GLOB '*[^0-9]*')))+1 AS TEXT) RETURNING value";
 for(let attempt=0;attempt<20;attempt++){
  const row=await db1(env,nextSql);
  const code=String(row&&row.value||"");
  if(!/^[1-9]\d{0,4}$/.test(code))throw new Error("Kino kodlari 99 999 limitiga yetgan yoki avtomatik kod hisoblanmadi.");
  const used=await db1(env,"SELECT 1 ok FROM movies WHERE code=? UNION ALL SELECT 1 ok FROM series WHERE code=? LIMIT 1",[code,code]);
  if(!used)return code;
 }
 throw new Error("Bo‘sh kino kodi ajratilmadi. Admin bilan tekshiring.");
}

async function premiumEmojiHtml(env,value){
 let text=String(value==null?"":value),map={};
 try{map=JSON.parse((await appSetting(env,"premium_emoji_map"))||"{}")||{};}catch(_){return text;}
 const entries=Object.entries(map).filter(([glyph,id])=>glyph&&/^\d+$/.test(String(id||""))).sort((a,b)=>b[0].length-a[0].length);
 if(!entries.length)return text;
 const byGlyph=new Map(entries);
 const letterIds=new Map();
 for(const [glyph,id] of entries)if(/^[A-Za-z]$/.test(glyph))letterIds.set(glyph.toUpperCase(),String(id));
 const headlinePhrases=["ADMIN PANEL","XUSH KELIBSIZ","XUSH KELDINGIZ","BOSH MENYU","ASOSIY MENYU","KINO QIDIRISH","KINOLAR RO‘YXATI","KINOLAR RO'YXATI","PRIME STATUS","PRIME OBUNA","TARIFLAR","TO‘LOV","TO'LOV","KINO BUYURTMA QILISH","KINO BOSHQARUVI","STATISTIKA","BALANS","KANALLAR","ADMINLAR","KINO IMPORTI","SERIAL BO‘LIMI","SERIAL BO'LIMI","YANGI KINOLAR","PREMIUM"];
 const transformHeadlineLetters=segment=>{
  if(!letterIds.size)return segment;
  for(const phrase of headlinePhrases){
   segment=segment.replace(new RegExp(phrase,"giu"),matched=>Array.from(matched).map(char=>{
    if(!/[A-Za-z]/.test(char))return char;
    const id=letterIds.get(char.toUpperCase());
    return id?'<tg-emoji emoji-id="'+id+'">'+char.toUpperCase()+'</tg-emoji>':char;
   }).join(""));
  }
  return segment;
 };
 const fallbackGlyph=["✨","🎬","💎","🍿","🎥","📹","⚪","💤","📔"].find(glyph=>byGlyph.has(glyph));
 const fallbackTag=fallbackGlyph?'<tg-emoji emoji-id="'+String(byGlyph.get(fallbackGlyph))+'">'+fallbackGlyph+'</tg-emoji>':"";
 const aliases=[["👨‍💻","✨"],["🔎","🎬"],["🔍","🎬"],["📚","🍿"],["⭐","⭐️"],["📸","📹"],["📷","📹"],["📊","📔"],["📈","📔"],["📢","📹"],["🔗","✨"],["📥","📹"],["⬇️","📹"],["🗄️","📹"],["📺","🎥"],["▶️","🎥"],["➕","✨"],["✏️","🎥"],["📝","📔"],["🗑️","⚪"],["❌","⚪"],["⬅️","⚪"],["↩️","⚪"],["✅","✨"],["🎁","✨"],["💵","💰"],["💳","💰"],["🛒","🍿"],["📽️","🎥"],["⚙️","✨"],["💎","🏆"],["👑","🏆"],["📺","🎥"],["🔒","⭐️"],["🔓","✨"],["🤝","🎁"],["💳","🎟"],["💵","🎟"],["🧾","🎟"],["📦","🎬"],["📅","🎯"],["💰","🎟"],["💸","🎟"]];
 const transformOutsideTags=(input,transform)=>{
  const parts=String(input).split(/(<[^>]+>)/g);let inCustom=false;
  for(let i=0;i<parts.length;i++){
   if(i%2===1){
    if(/^<tg-emoji\b/i.test(parts[i]))inCustom=true;
    else if(/^<\/tg-emoji\s*>/i.test(parts[i]))inCustom=false;
    continue;
   }
   if(!inCustom)parts[i]=transform(parts[i]);
  }
  return parts.join("");
 };
 text=transformOutsideTags(text,transformHeadlineLetters);
 text=transformOutsideTags(text,segment=>{
  for(const [from,to] of aliases)if(byGlyph.has(to))segment=segment.split(from).join(to);
  return segment;
 });
 const keycapPattern="(?:[0-9](?:\\uFE0F)?\\u20E3)";
 const pictographicPattern="(?:\\p{Extended_Pictographic}(?:\\uFE0F|\\uFE0E)?(?:\\u200D\\p{Extended_Pictographic}(?:\\uFE0F|\\uFE0E)?)*)";
 const emojiPattern=new RegExp(keycapPattern+"|"+pictographicPattern+"|\\p{Regional_Indicator}{2}","gu");
 text=transformOutsideTags(text,segment=>segment.replace(emojiPattern,glyph=>{
  const id=byGlyph.get(glyph);
  if(id)return '<tg-emoji emoji-id="'+String(id)+'">'+glyph+'</tg-emoji>';
  return fallbackTag||glyph;
 }));
 const digits={};
 for(const [glyph,id] of entries){
  const match=glyph.match(/^([0-9])(?:\uFE0F)?(?:\u20E3)?$/u);
  if(match&&!digits[match[1]])digits[match[1]]={id:String(id),glyph};
 }
 text=transformOutsideTags(text,segment=>segment.replace(/\d+/g,run=>[...run].map(d=>{
  const item=digits[d];
  return item?'<tg-emoji emoji-id="'+item.id+'">'+item.glyph+'</tg-emoji>':d;
 }).join("")));
 return text;
}
async function premiumEmojiMarkup(env,markup,chatId){
 if(!markup||typeof markup!=="object")return markup;
 let map={};
 try{map=JSON.parse((await appSetting(env,"premium_emoji_map"))||"{}")||{};}catch(_){return markup;}
 const all=Object.entries(map).filter(([glyph,id])=>glyph&&/^\d+$/.test(String(id||"")));
 if(!all.length)return markup;
 const entries=all.filter(([glyph])=>!/^([0-9])(?:\uFE0F)?(?:\u20E3)?$/u.test(glyph)).sort((a,b)=>b[0].length-a[0].length);
 const result=JSON.parse(JSON.stringify(markup));
 const byGlyph=new Map(all),digitIcons={};
 for(const [glyph,id] of all){
  const m=glyph.match(/^([0-9])(?:\uFE0F)?(?:\u20E3)?$/u);
  if(m&&!digitIcons[m[1]])digitIcons[m[1]]=String(id);
 }
 const choose=(options)=>{for(const glyph of options){if(byGlyph.has(glyph))return glyph;}return null;};
 const semantic=(label)=>{
  const t=String(label||"").toLowerCase();
  const groups=[
   [/kino qidir|qidirish|search/,["🎬","🍿","🎥"]],
   [/kinolar ro.?yxati|katalog|catalog|ro.?yxat/,["🍿","📔","🎬"]],
   [/prime|obuna|tarif/,["⭐️","💎","✨"]],
   [/instagram|kamera/,["📹","🎥"]],
   [/buyurtma|order/,["🎬","🍿","💎"]],
   [/admin|boshqaruv/,["✨","🎬","📹"]],
   [/statistika|statistic/,["📔","💰","💸"]],
   [/balance|balans/,["💰","💸"]],
   [/kanal/,["📹","🎥"]],
   [/karta|card|to.?lov/,["💸","💰"]],
   [/referral|taklif/,["✨","💎"]],
   [/import|yuklash|download/,["📹","🎥","🎬"]],
   [/server|arxiv/,["📹","🎥"]],
   [/serial|qism|episode/,["🎥","🎬","🍿"]],
   [/qo.?shish|add/,["✨","💎"]],
   [/tahrirlash|edit/,["🎥","📔"]],
   [/o.?chirish|delete/,["⚪","💤"]],
   [/orqaga|oldingi|back/,["⚪","✨"]],
   [/bekor|cancel/,["⚪","💤"]],
   [/tasdiq|saqlash|save|done/,["✨","💎"]],
   [/bepul|free/,["🆓","✨"]],
   [/pulli|paid/,["💰","💸"]],
   [/keyingi|next/,["🍿","✨"]],
   [/sahifa|page/,["📔","✨"]],
   [/login|akkaunt|ulash/,["💎","✨"]],
   [/xush kelib|welcome/,["🎬","✨"]]
  ];
  for(const [pattern,options] of groups)if(pattern.test(t)){const found=choose(options);if(found)return found;}
  return null;
 };
 const stripLeading=s=>String(s||"").replace(/^\s*\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?)*\s*/u,"");
 const planButton=button=>{
  if(!button||typeof button!=="object"||typeof button.text!=="string")return null;
  const original=button.text;
  const episode=original.match(/^▶️\s*(\d+)-qism$/i);
  if(episode){
   const n=episode[1],id=byGlyph.get(n)||digitIcons[n]||(n.length===1?digitIcons[n]:null);
   if(id)return {id:String(id),text:"qism"};
  }
  const selected=entries.find(([glyph])=>original.startsWith(glyph));
  if(selected)return {id:String(selected[1]),text:original.slice(selected[0].length).replace(/^\s+/,"")};
  const glyph=semantic(original);
  if(glyph&&byGlyph.has(glyph))return {id:String(byGlyph.get(glyph)),text:stripLeading(original)};
  const fallback=choose(["✨","🎬","💎","🍿","🎥","📹","⚪","💤","📔","🆓","💰","💸"]);
  if(fallback)return {id:String(byGlyph.get(fallback)),text:stripLeading(original)};
  return null;
 };

 // Reply-keyboard buttons send their text back as a new message.
 // Keep a canonical alias for every stripped label and preserve ambiguous labels.
 const aliasKey=chatId!==undefined&&chatId!==null?"premium_button_aliases:"+String(chatId):"premium_button_aliases";
 let aliases={};
 try{aliases=JSON.parse((await appSetting(env,aliasKey))||"{}")||{};}catch(_){aliases={};}
 const replyButtons=[];
 if(Array.isArray(result.keyboard)){
  for(const row of result.keyboard)if(Array.isArray(row))for(const button of row){
   const plan=planButton(button);
   if(plan)replyButtons.push({button,original:button.text,plan});
  }
 }
 const counts={};
 for(const item of replyButtons){
  if(item.plan.text!==item.original){
   const key=item.plan.text;
   counts[key]??=new Set();
   counts[key].add(item.original);
  }
 }
 let aliasesChanged=false;
 for(const item of replyButtons){
  item.button.icon_custom_emoji_id=item.plan.id;
  if(item.plan.text===item.original)continue;
  const key=item.plan.text,prior=aliases[key];
  const ambiguous=(counts[key]&&counts[key].size>1)||(prior!==undefined&&prior!==null&&prior!==item.original)||prior===null;
  if(ambiguous){
   // Keep the original command text when two buttons would otherwise collide.
   item.button.text=item.original;
   if(aliases[key]!==null){aliases[key]=null;aliasesChanged=true;}
  }else{
   item.button.text=item.plan.text;
   if(aliases[key]!==item.original){aliases[key]=item.original;aliasesChanged=true;}
  }
 }
 if(aliasesChanged){
  try{await setAppSetting(env,aliasKey,JSON.stringify(aliases));}catch(error){console.log("Premium button aliases save failed",String(error&&error.message||error));}
 }

 // Inline buttons use callback_data, so their labels can be shortened safely.
 if(Array.isArray(result.inline_keyboard)){
  for(const row of result.inline_keyboard)if(Array.isArray(row))for(const button of row){
   const plan=planButton(button);
   if(!plan)continue;
   button.icon_custom_emoji_id=plan.id;
   button.text=plan.text;
  }
 }
 return result;
}
async function normalizePremiumButtonCommand(env,value,chatId){
 const text=String(value==null?"":value).trim();
 if(!text)return text;
 try{
  const aliasKey=chatId!==undefined&&chatId!==null?"premium_button_aliases:"+String(chatId):"premium_button_aliases";
  const aliases=JSON.parse((await appSetting(env,aliasKey))||"{}")||{};
  if(Object.prototype.hasOwnProperty.call(aliases,text))return typeof aliases[text]==="string"?aliases[text]:text;
 }catch(_){}
 return Object.prototype.hasOwnProperty.call(LEGACY_PREMIUM_BUTTON_ALIASES,text)?LEGACY_PREMIUM_BUTTON_ALIASES[text]:text;
}
async function reactToIncomingMessage(env,m){
 if(!m||!m.chat||m.chat.type==="channel"||!m.message_id||!m.from||m.from.is_bot)return false;
 const customEntities=[...(Array.isArray(m.entities)?m.entities:[]),...(Array.isArray(m.caption_entities)?m.caption_entities:[])].filter(e=>e&&e.type==="custom_emoji"&&e.custom_emoji_id);
 if(m.sticker&&m.sticker.custom_emoji_id)customEntities.push({custom_emoji_id:m.sticker.custom_emoji_id});
 let customIds=customEntities.map(e=>String(e.custom_emoji_id)).filter(Boolean);
 if(!customIds.length){
  try{
   const map=JSON.parse((await appSetting(env,"premium_emoji_map"))||"{}")||{};
   customIds=Object.values(map).map(String).filter(id=>/^\d+$/.test(id));
  }catch(_){}
 }
 if(customIds.length){
  const customId=customIds[Math.floor(Math.random()*customIds.length)];
  try{
   await api(env,"setMessageReaction",{chat_id:m.chat.id,message_id:m.message_id,reaction:[{type:"custom_emoji",custom_emoji_id:customId}],is_big:true});
   return true;
  }catch(_){}
 }
 const reactions=["❤️","👍","🎉","⚡","👏","😍","🤩","🥰","💯","🔥","👀","🫶","🙏","🥳"];
 const emoji=reactions[Math.floor(Math.random()*reactions.length)];
 try{
  await api(env,"setMessageReaction",{chat_id:m.chat.id,message_id:m.message_id,reaction:[{type:"emoji",emoji}],is_big:true});
  return true;
 }catch(_){return false;}
}
async function capturePremiumEmojiMap(env,m){
 const sample=String(m.text||m.caption||"");
 const entities=[...(Array.isArray(m.entities)?m.entities:[]),...(Array.isArray(m.caption_entities)?m.caption_entities:[])];
 const found={};
 for(const e of entities){
  if(!e||e.type!=="custom_emoji"||!e.custom_emoji_id)continue;
  const start=Number(e.offset),length=Number(e.length);
  if(!Number.isInteger(start)||!Number.isInteger(length)||start<0||length<1)continue;
  const glyph=sample.slice(start,start+length);
  if(!glyph||!glyph.trim())continue;
  found[glyph]=String(e.custom_emoji_id);
 }
 if(!Object.keys(found).length)return {ok:false,count:0};
 let old={};
 try{old=JSON.parse((await appSetting(env,"premium_emoji_map"))||"{}")||{};}catch(_){}
 const merged=Object.assign({},old,found);
 await setAppSetting(env,"premium_emoji_map",JSON.stringify(merged));
 return {ok:true,count:Object.keys(found).length,total:Object.keys(merged).length,glyphs:Object.keys(found)};
}
function now(){return new Date().toISOString().slice(0,19).replace("T"," ");}
function esc(x){return String(x==null?"":x).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function num(x){return Number(x||0).toLocaleString("en-US").replace(/,/g," ");}
async function isReceiptBanned(env,userId){
 return !!(await db1(env,"SELECT 1 ok FROM receipt_bans WHERE user_id=?",[userId]));
}
async function logChatMessage(env,chatId,messageId,source){
 const cid=Number(chatId),mid=Number(messageId);
 if(!Number.isSafeInteger(cid)||cid<=0||!Number.isSafeInteger(mid)||mid<=0)return;
 try{await dbRun(env,"INSERT OR IGNORE INTO chat_message_log(chat_id,message_id,created_at,source) VALUES(?,?,?,?)",[cid,mid,now(),source||"bot"]);}catch(e){console.log("Receipt history log failed",String(e&&e.message||e));}
}
async function deleteReceiptHistory(env,userId){
 const rows=await dbAll(env,"SELECT message_id FROM chat_message_log WHERE chat_id=? AND datetime(created_at)>=datetime('now','-48 hours') ORDER BY message_id DESC LIMIT 1000",[userId]);
 let deleted=0,failed=0;
 for(let i=0;i<rows.length;i+=20){
  const batch=await Promise.allSettled(rows.slice(i,i+20).map(x=>api(env,"deleteMessage",{chat_id:userId,message_id:x.message_id})));
  for(const result of batch)if(result.status==="fulfilled")deleted++;else failed++;
 }
 await dbRun(env,"DELETE FROM chat_message_log WHERE chat_id=?",[userId]);
 await dbRun(env,"DELETE FROM fsm_states WHERE user_id=?",[userId]);
 return {attempted:rows.length,deleted,failed};
}
async function api(env,m,p){
 const payload=Object.assign({},p||{});
 if(payload.parse_mode==="HTML"){
  if(typeof payload.text==="string")payload.text=await premiumEmojiHtml(env,payload.text);
  if(typeof payload.caption==="string")payload.caption=await premiumEmojiHtml(env,payload.caption);
 }
 if(payload.reply_markup)payload.reply_markup=await premiumEmojiMarkup(env,payload.reply_markup,payload.chat_id);
 const r=await fetch("https://api.telegram.org/bot"+env.BOT_TOKEN+"/"+m,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)});
 const j=await r.json();if(!r.ok||!j.ok)throw new Error("Telegram "+m+": "+(j.description||r.status));
 if(Number(payload.chat_id)>0&&["sendMessage","sendPhoto","sendVideo","sendDocument","sendAnimation","sendVoice","sendAudio","sendSticker"].includes(m)){
  const sent=Array.isArray(j.result)?j.result:[j.result];
  for(const item of sent)if(item&&item.message_id)await logChatMessage(env,payload.chat_id,item.message_id,"bot");
 }
 return j.result;
}
async function send(env,id,text,extra){try{return await api(env,"sendMessage",Object.assign({chat_id:id,text:text,parse_mode:"HTML",disable_web_page_preview:true},extra||{}));}catch(e){if(/bot was blocked|user is deactivated|chat not found|forbidden/i.test(String(e.message||e))){try{await dbRun(env,"UPDATE users SET blocked_at=? WHERE user_id=?",[now(),id]);}catch(_){}}throw e;}}
async function cb(env,id,text,alert){try{return await api(env,"answerCallbackQuery",{callback_query_id:id,text:text||"",show_alert:!!alert});}catch(_){return null;}}
function mainKb(){return {keyboard:[[{text:"🔎 Kino qidirish",style:"primary"}],[{text:"⭐ Prime status",style:"success"},{text:"📚 Kinolar ro'yxati",style:"primary"}],[{text:"📸 Instagramga qaytish",style:"primary"},{text:"🎬 Kino buyurtma qilish",style:"success"}]],resize_keyboard:true,is_persistent:true};}
function adminKb(superUser){
 const rows=[
  [{text:"🎬 Kino boshqaruvi",style:"primary"},{text:"📊 Statistika",style:"primary"}],
  [{text:"💳 Karta sozlamalari",style:"primary"},{text:"📢 Kanallar",style:"primary"}],
  [{text:"🔗 Mening referralim",style:"success"}]
 ];
 if(superUser){
  rows.push([{text:"📥 Kino importi",style:"success"}]);
  rows.push([{text:"✨ Premium emoji ulash",style:"success"}]);
  rows.push([{text:"📨 Xabar yuborish",style:"primary"}]);
  rows.push([{text:"🏷 Aksiya / Narxlar",style:"primary"}]);
  rows.push([{text:"👥 Adminlar",style:"primary"},{text:"🛠 Texnik",style:"primary"}]);
 }else{
  rows.push([{text:"💰 Balance",style:"success"}]);
  rows.push([{text:"📨 Xabar yuborish",style:"primary"}]);
 }
 return {keyboard:rows,resize_keyboard:true,is_persistent:true};
}
function importKb(){return {keyboard:[
 [{text:"🎬 Kino +",style:"success"}],
 [{text:"✨ Premium emoji ulash",style:"primary"}],
 [{text:"📥 1500 kino import / akkaunt",style:"success"}],
 [{text:"🔄 Yangi kinolarni serverga yuklash",style:"primary"}],
 [{text:"🧹 Serial bazasini tuzatish va davom ettirish",style:"primary"}],
 [{text:"🔐 Telegram akkauntni uzish",style:"danger"}],
 [{text:"⬅️ Admin panel"}]
],resize_keyboard:true,is_persistent:true};}

function manualImportTypeKb(){return {inline_keyboard:[[{text:"🆓 Free",callback_data:"manual_import_type:0",style:"success"},{text:"⭐ Prime",callback_data:"manual_import_type:1",style:"primary"}]]};}
function manualImportKb(count){
 return {keyboard:[
  [{text:"✅ Bazaga saqlash",style:"success"}],
  [{text:"❌ Bekor qilish",style:"danger"}]
 ],resize_keyboard:true,is_persistent:true};
}
function parseManualArchivePost(m,sourceChannelId){
 const origin=m.forward_origin&&m.forward_origin.type==="channel"?{chat:m.forward_origin.chat,message_id:m.forward_origin.message_id}:m.forward_from_chat?{chat:m.forward_from_chat,message_id:m.forward_from_message_id}:null;
 if(!origin||!origin.chat||!origin.message_id)return {error:"Videoni asl Server kanalidan oddiy FORWARD qilib yuboring. Copy/paste yoki telefondan qayta yuklangan fayl qabul qilinmaydi."};
 if(String(origin.chat.id)!==String(sourceChannelId))return {error:"Bu post asl Server kanalidan emas. Manba: -1003863001827. KINO SERVER esa alohida arxiv kanal."};
 const media=m.video||(m.document&&(/^video\//i.test(String(m.document.mime_type||""))||/\.(mp4|mkv|mov|webm|m4v)$/i.test(String(m.document.file_name||"")))?m.document:null);
 if(!media||!media.file_id)return {error:"Forward qilingan post ichida video topilmadi."};
 const caption=String(m.caption||m.text||"").replace(/<[^>]*>/g,"");
 const titleMatch=caption.match(/(?:^|\n)\s*(?:[🎬📺🎞️🍿]\s*)?kino\s*nomi\s*[:：]\s*(.+?)\s*$/im);
 const kinoCodeMatch=caption.match(/(?:^|\n)\s*(?:[🔢📌🎬]\s*)?kino\s*kodi\s*[:：-]\s*#?(\d{1,5})(?:\/\d{1,4})?\s*$/im);
 const serialCodeMatch=caption.match(/(?:^|\n)\s*(?:[📺🔢]\s*)?serial\s*kodi\s*[:：-]\s*#?(\d{1,5})\s*$/im);
 const partMatch=caption.match(/(?:^|\n)\s*(?:[🎞️🔢]\s*)?(?:serial\s*)?qism(?:i)?\s*[:：-]\s*(\d{1,4})(?:\s*\/\s*(\d{1,4}))?\s*$/im);
 const fallbackCode=caption.match(/(?:^|\n)\s*(?:kod(?:i)?|code)\s*[:：-]\s*#?(\d{1,5})(?:\/\d{1,4})?\s*$/im)||caption.match(/#(\d{1,5})(?:\/\d{1,4})?/);
 const code=String((kinoCodeMatch&&kinoCodeMatch[1])||(serialCodeMatch&&serialCodeMatch[1])||(fallbackCode&&fallbackCode[1])||"");
 if(!/^\d{1,5}$/.test(code))return {error:"Manba post captionida «Kod: 1502» yoki «Kino kodi: #1502» ko‘rinishidagi kod topilmadi."};
 let title=String(titleMatch&&titleMatch[1]||"").trim();
 if(!title){const first=caption.split(/\r?\n/).map(x=>x.trim()).find(x=>x&&!/^(?:kino\s*kodi|serial\s*kodi|serial\s*qism|qism|import\s*post\s*id|id\s*[:：]|kod(?:i)?\s*[:：]|⭐\s*faqat\s*prime)/i.test(x));title=String(first||"").replace(/^[🎬📺🎞️🍿\s]+/u,"").replace(/^kino\s*nomi\s*[:：]?\s*/i,"").trim();}
 title=title.slice(0,180);if(!title)return {error:"Kino nomini asl Server postidan aniqlab bo‘lmadi."};
 const seriesCode=serialCodeMatch?String(serialCodeMatch[1]):(partMatch?code:null),part=partMatch?Number(partMatch[1]):null,total=partMatch&&partMatch[2]?Number(partMatch[2]):null;
 return {code,series_code:seriesCode,part,total,title,prime_only:/faqat\s*prime|prime\s*only|only\s*prime/i.test(caption)?1:0,file_id:String(media.file_id),send_method:m.video?"sendVideo":"sendDocument",source_chat_id:String(origin.chat.id),source_message_id:Number(origin.message_id)};
}
function manualArchiveCaption(item,code,seriesCode,part,total,primeOnly){
 const rows=["Kino nomi: "+esc(item.title),"Kino kodi: #"+esc(code)];
 if(seriesCode){rows.push("Serial kodi: #"+esc(seriesCode));rows.push("Serial qismi: "+Number(part)+"/"+Number(total));}
 rows.push("Import post ID: "+Number(item.source_message_id));
 rows.push(primeOnly?"⭐ Faqat Prime":"🆓 Oddiy");
 return rows.join("\n");
}
async function uploadManualArchivePost(env,targetId,item,code,seriesCode,part,total,primeOnly){
 const method=item.send_method==="sendDocument"?"sendDocument":"sendVideo",mediaKey=method==="sendDocument"?"document":"video";
 const post=await api(env,method,{chat_id:targetId,[mediaKey]:item.file_id,caption:manualArchiveCaption(item,code,seriesCode,part,total,primeOnly),parse_mode:"HTML",...(method==="sendVideo"?{supports_streaming:true}:{})});
 const media=post.video||post.document||null;
 return {chat_id:String(targetId),message_id:Number(post.message_id),file_id:String(media&&media.file_id||item.file_id)};
}
async function saveManualImport(env,items,adminId,targetId){
 targetId=String(targetId||"");if(!targetId)throw new Error("KINO SERVER arxiv kanali sozlanmagan.");
 const me=await api(env,"getMe",{}),member=await api(env,"getChatMember",{chat_id:targetId,user_id:me.id});
 if(member.status!=="administrator"&&member.status!=="creator")throw new Error("Bot KINO SERVER kanalida administrator emas.");
 if(member.can_post_messages===false)throw new Error("Botda KINO SERVER kanaliga post yuborish huquqi yo‘q.");
 const groups=new Map();for(const item of items){const key=String(item.series_code||item.code);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(item);}
 const result={movies:0,series:0,episodes:0,duplicates:0,conflicts:[],target_channel:targetId};
 for(const [code,sourceRows] of groups){
  const rows=sourceRows.slice().sort((a,b)=>Number(a.source_message_id)-Number(b.source_message_id)),titleKey=normalizeSearchValue(rows[0].title);
  if(rows.some(x=>normalizeSearchValue(x.title)!==titleKey)){result.conflicts.push("#"+code+": bir xil kodli manba postlarida turli nomlar bor");continue;}
  const primeValues=[...new Set(rows.map(x=>Number(x.prime_only)===1?1:0))];
  if(primeValues.length!==1){result.conflicts.push("#"+code+": serial qismlarida Free/Prime tanlovi bir xil emas; guruh saqlanmadi");continue;}
  const primeOnly=primeValues[0],isSeries=rows.length>1||rows.some(x=>x.series_code||Number(x.part)>0);
  if(!isSeries){
   const old=await db1(env,"SELECT * FROM movies WHERE code=?",[code]),oldSeries=await db1(env,"SELECT id,title FROM series WHERE code=?",[code]);
   if(old||oldSeries){if(old&&normalizeSearchValue(old.title)===titleKey&&String(old.storage_chat_id||"")===targetId&&Number(old.storage_message_id)>0)result.duplicates++;else result.conflicts.push("#"+code+": bu kod bazada band, mavjud kontent o‘zgartirilmadi");continue;}
   const item=rows[0];let archived;
   try{archived=await uploadManualArchivePost(env,targetId,item,code,null,null,null,primeOnly);}catch(e){result.conflicts.push("#"+code+": KINO SERVERga yuklanmadi — "+String(e.message||"Telegram xatosi").slice(0,120));continue;}
   try{const saved=await dbRun(env,"INSERT INTO movies(code,title,file_id,link_url,prime_only,views,added_by,created_at,storage_chat_id,storage_message_id) VALUES(?,?,?,NULL,?,0,?,?,?,?) ON CONFLICT(code) DO UPDATE SET title=excluded.title,file_id=excluded.file_id,prime_only=excluded.prime_only,storage_chat_id=excluded.storage_chat_id,storage_message_id=excluded.storage_message_id",[code,item.title,archived.file_id,primeOnly,adminId,now(),archived.chat_id,archived.message_id]);if(saved.meta&&saved.meta.changes===1)result.movies++;}
   catch(e){try{await api(env,"deleteMessage",{chat_id:archived.chat_id,message_id:archived.message_id});}catch(_){}result.conflicts.push("#"+code+": bazaga yozilmadi — "+String(e.message||"DB xatosi").slice(0,100));}
   continue;
  }
  const oldMovie=await db1(env,"SELECT id,title FROM movies WHERE code=?",[code]);if(oldMovie){result.conflicts.push("#"+code+": serial kodi kino kodi bilan band; hech narsa o‘zgartirilmadi");continue;}
  const oldSeries=await db1(env,"SELECT * FROM series WHERE code=?",[code]);
  if(oldSeries&&normalizeSearchValue(oldSeries.title)!==titleKey){result.conflicts.push("#"+code+": shu serial kodi boshqa nom bilan band; hech narsa o‘zgartirilmadi");continue;}
  if(oldSeries&&Number(oldSeries.prime_only||0)!==primeOnly){result.conflicts.push("#"+code+": mavjud serialning Free/Prime holati boshqacha; hech narsa o‘zgartirilmadi");continue;}
  const hasParts=rows.some(x=>Number(x.part)>0);
  if(hasParts&&rows.some(x=>!Number.isInteger(Number(x.part))||Number(x.part)<1)){result.conflicts.push("#"+code+": qism raqamlari to‘liq emas");continue;}
  const ordered=hasParts?rows.slice().sort((a,b)=>Number(a.part)-Number(b.part)):rows,partNumbers=hasParts?ordered.map(x=>Number(x.part)):ordered.map((x,i)=>i+1);
  if(new Set(partNumbers).size!==partNumbers.length||partNumbers.some(x=>x<1)){result.conflicts.push("#"+code+": bir xil yoki noto‘g‘ri qism raqami takrorlangan");continue;}
  const total=Math.max(ordered.length,...ordered.map(x=>Number(x.total)||0),...partNumbers);
  let serial=oldSeries,createdSeries=false;
  if(serial){
   let conflict=false;
   for(let i=0;i<ordered.length;i++){const part=partNumbers[i],exists=await db1(env,"SELECT * FROM series_episodes WHERE series_id=? AND episode_no=?",[serial.id,part]);if(exists){const expected=part===1?code:code+"/"+(part-1);if(String(exists.code||"")===expected&&normalizeSearchValue(exists.title||serial.title)===titleKey&&String(exists.storage_chat_id||"")===targetId&&Number(exists.storage_message_id)>0)result.duplicates++;else{result.conflicts.push("#"+code+"/"+part+": qism bazada band yoki arxiv bilan mos emas");conflict=true;}}}
   if(conflict)continue;
  }else{
   const created=await dbRun(env,"INSERT INTO series(code,title,prime_only,created_at) VALUES(?,?,?,?)",[code,ordered[0].title,primeOnly,now()]);
   if(!created.meta||created.meta.changes!==1){result.conflicts.push("#"+code+": serial bazada yaratilmadi");continue;}
   serial=await db1(env,"SELECT * FROM series WHERE code=?",[code]);createdSeries=!!serial;
  }
  if(!serial){result.conflicts.push("#"+code+": serial yozuvi topilmadi");continue;}
  if(primeOnly&&!serial.prime_only)await dbRun(env,"UPDATE series SET prime_only=1 WHERE id=?",[serial.id]);
  for(let i=0;i<ordered.length;i++){
   const item=ordered[i],part=partNumbers[i],displayCode=part===1?code:code+"/"+(part-1),exists=await db1(env,"SELECT * FROM series_episodes WHERE series_id=? AND episode_no=?",[serial.id,part]);
   if(exists){if(String(exists.code||"")===displayCode&&String(exists.storage_chat_id||"")===targetId&&Number(exists.storage_message_id)>0)continue;result.conflicts.push("#"+displayCode+": mavjud qism saqlab qolindi");continue;}
   let archived;try{archived=await uploadManualArchivePost(env,targetId,item,displayCode,code,part,total,primeOnly);}catch(e){result.conflicts.push("#"+displayCode+": KINO SERVERga yuklanmadi — "+String(e.message||"Telegram xatosi").slice(0,120));continue;}
   try{const saved=await dbRun(env,"INSERT INTO series_episodes(series_id,episode_no,code,source_message_id,title,file_id,link_url,storage_chat_id,storage_message_id,views,created_at) VALUES(?,?,?,?,?,?,NULL,?,?,0,?) ON CONFLICT(series_id,episode_no) DO UPDATE SET code=excluded.code,source_message_id=excluded.source_message_id,title=excluded.title,file_id=excluded.file_id,storage_chat_id=excluded.storage_chat_id,storage_message_id=excluded.storage_message_id",[serial.id,part,displayCode,item.source_message_id,item.title,archived.file_id,archived.chat_id,archived.message_id,now()]);if(saved.meta&&saved.meta.changes===1){result.episodes++;result.series=1;}}
   catch(e){try{await api(env,"deleteMessage",{chat_id:archived.chat_id,message_id:archived.message_id});}catch(_){}result.conflicts.push("#"+displayCode+": bazaga yozishda xato — "+String(e.message||"DB xatosi").slice(0,100));}
  }
  if(createdSeries){const count=await db1(env,"SELECT COUNT(*) n FROM series_episodes WHERE series_id=?",[serial.id]);if(!count||Number(count.n)===0)await dbRun(env,"DELETE FROM series WHERE id=?",[serial.id]);}
 }
 return result;
}


function messageKb(superUser){const rows=[];if(superUser)rows.push([{text:"📨 Barchaga xabar",style:"danger"}]);rows.push([{text:superUser?"👤 Bitta userga xabar":"👤 Userga xabar",style:"primary"}],[{text:"⬅️ Admin panel"}]);return {keyboard:rows,resize_keyboard:true,is_persistent:true};}
function movieKb(){return {keyboard:[
 [{text:"➕ Kino qo'shish",style:"success"},{text:"✏️ Kino tahrirlash",style:"primary"}],
 [{text:"🗑 Kino o'chirish",style:"danger"}],
 [{text:"⬅️ Admin panel"}]
],resize_keyboard:true,is_persistent:true};}
function backKb(){return {keyboard:[[{text:"⬅️ Orqaga"},{text:"❌ Bekor qilish",style:"danger"}]],resize_keyboard:true};}
function cardKb(){return {keyboard:[[{text:"➕ Karta qo'shish",style:"success"},{text:"🔄 Kartani almashtirish",style:"primary"}],[{text:"👀 Hozirgi kartani ko'rish",style:"primary"},{text:"🗑 Kartani o'chirish",style:"danger"}],[{text:"⬅️ Admin panel"}]],resize_keyboard:true,is_persistent:true};}
function movieMediaKb(){return {keyboard:[[{text:"⏭ O'tkazib yuborish",style:"primary"}],[{text:"⬅️ Orqaga"},{text:"❌ Bekor qilish",style:"danger"}]],resize_keyboard:true};}
function channelKb(superUser){const rows=[[{text:"➕ Kanal qo'shish",style:"success"},{text:"🗑 Kanal o'chirish",style:"danger"}],[{text:"📋 Kanallar",style:"primary"}]];if(superUser)rows[1].push({text:"🗄 Kino serveri",style:"success"});rows.push([{text:"⬅️ Admin panel"}]);return {keyboard:rows,resize_keyboard:true,is_persistent:true};}
function serverKb(){return {keyboard:[[{text:"📦 Server kanal qo'shish / almashtirish",style:"success"}],[{text:"📄 Server holati",style:"primary"},{text:"📤 Eski kinolarni arxivlash",style:"success"}],[{text:"⬅️ Kanallarga qaytish"}]],resize_keyboard:true,is_persistent:true};}
function movieEditKb(){return {inline_keyboard:[[{text:"✏️ Kod",callback_data:"editmenu:code",style:"primary"},{text:"📝 Nomi",callback_data:"editmenu:title",style:"primary"}],[{text:"🎬 Video",callback_data:"editmenu:video",style:"primary"},{text:"🔗 Link",callback_data:"editmenu:link",style:"primary"}],[{text:"⭐ Kino turi",callback_data:"editmenu:type",style:"success"}],[{text:"⬅️ Kino boshqaruvi",callback_data:"editmenu:back",style:"primary"}]]};}
function broadcastTargetKb(){return {inline_keyboard:[[{text:"👥 Barcha userlar",callback_data:"broadcast_target:all",style:"primary"}],[{text:"⭐ Faqat Prime",callback_data:"broadcast_target:prime",style:"success"},{text:"🆓 Oddiy userlar",callback_data:"broadcast_target:regular",style:"primary"}]]};}
function broadcastConfirmKb(){return {inline_keyboard:[[{text:"✅ Yuborish",callback_data:"broadcast:send",style:"success"},{text:"❌ Bekor qilish",callback_data:"broadcast:cancel",style:"danger"}]]};}
function csvCell(v){const s=String(v==null?"":v);return '"'+s.replace(/"/g,'""')+'"';}
async function sendCsv(env,id,name,rows){if(!rows.length)return;const headers=Object.keys(rows[0]);const csv=String.fromCharCode(0xFEFF)+[headers,...rows.map(r=>headers.map(k=>r[k]))].map(r=>r.map(csvCell).join(",")).join(String.fromCharCode(13,10));const form=new FormData();form.append("chat_id",String(id));form.append("document",new Blob([csv],{type:"text/csv;charset=utf-8"}),name);const res=await fetch("https://api.telegram.org/bot"+env.BOT_TOKEN+"/sendDocument",{method:"POST",body:form});const j=await res.json();if(!res.ok||!j.ok)throw new Error("sendDocument: "+(j.description||res.status));}
async function subKb(env){const ch=await dbAll(env,"SELECT username,title FROM channels ORDER BY id");const rows=ch.map(c=>[{text:"📢 "+String(c.title||c.username).slice(0,55),url:"https://t.me/"+String(c.username||"").replace(/^@/,"")}]);rows.push([{text:"✅ Obuna bo'ldim",callback_data:"subcheck",style:"success"}]);return {inline_keyboard:rows};}
function inlineMovieKb(rows){return {inline_keyboard:rows.map(r=>[{text:(r.prime_only?"⭐ ":"🎬 ")+String(r.title).slice(0,45)+" — "+r.code,callback_data:"movie:"+r.id,style:r.prime_only?"success":"primary"}])};}
function stateData(s){try{return JSON.parse(s.data||"{}");}catch(_){return {};}}
async function stateGet(env,id){const s=await db1(env,"SELECT state,data FROM fsm_states WHERE user_id=?",[id]);return s?{state:s.state,data:stateData(s)}:null;}
async function stateSet(env,id,state,data){if(!state)return dbRun(env,"DELETE FROM fsm_states WHERE user_id=?",[id]);return dbRun(env,"INSERT INTO fsm_states(user_id,state,data,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET state=excluded.state,data=excluded.data,updated_at=excluded.updated_at",[id,state,JSON.stringify(data||{}),now()]);}
async function isSuper(user){return !!user&&String(user.username||"").toLowerCase()==="omono_v";}
async function upsert(env,u){const n=now();await dbRun(env,"INSERT INTO users(user_id,username,first_name,created_at,last_active_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,last_active_at=excluded.last_active_at,blocked_at=NULL",[u.id,u.username||null,u.first_name||"",n,n]);if(await isSuper(u))await dbRun(env,"INSERT INTO admins(user_id,username,added_by,created_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET username=excluded.username",[u.id,u.username||"omono_v",u.id,n]);}
async function isAdmin(env,u){if(await isSuper(u))return true;return !!(await db1(env,"SELECT 1 ok FROM admins WHERE user_id=?",[u.id]));}
async function superId(env){const r=await db1(env,"SELECT user_id FROM admins WHERE lower(COALESCE(username,''))='omono_v' LIMIT 1");return r?r.user_id:null;}
async function isPrime(env,id){const u=await db1(env,"SELECT prime_until FROM users WHERE user_id=?",[id]);if(!u||!u.prime_until)return false;const d=new Date(String(u.prime_until).replace(" ","T")+"Z");return !Number.isNaN(d.getTime())&&d.getTime()>Date.now();}
async function canUsePrime(env,u){return (await isAdmin(env,u))||(await isPrime(env,u.id));}
async function subscribed(env,u){if(await isAdmin(env,u))return true;const ch=await dbAll(env,"SELECT username FROM channels ORDER BY id");for(const c of ch){try{const m=await api(env,"getChatMember",{chat_id:c.username,user_id:u.id});if(m.status==="left"||m.status==="kicked"||(m.status==="restricted"&&!m.is_member))return false;}catch(_){return false;}}return true;}
async function refAdmin(env,id){const r=await db1(env,"SELECT admin_id FROM referrals WHERE user_id=?",[id]);return r?r.admin_id:null;}
async function setReferral(env,id,aid){if(id===aid)return;if(!(await db1(env,"SELECT 1 ok FROM admins WHERE user_id=?",[aid])))return;await dbRun(env,"INSERT OR IGNORE INTO referrals(user_id,admin_id,created_at) VALUES(?,?,?)",[id,aid,now()]);await dbRun(env,"UPDATE users SET referred_by=? WHERE user_id=? AND referred_by IS NULL",[aid,id]);}
async function showMain(env,id){return send(env,id,"🎬 KinoCinema botiga xush kelibsiz!\n\nKerakli bo'limni tanlang:",{reply_markup:mainKb()});}
async function showSub(env,id){return send(env,id,"🔒 Avval majburiy kanalga obuna bo'ling.",{reply_markup:await subKb(env)});}
async function showAdmin(env,id,s){return send(env,id,"👨‍💻 Admin panel",{reply_markup:adminKb(s)});}
async function prices(env){return dbAll(env,"SELECT * FROM prime_prices ORDER BY CASE plan_key WHEN '7' THEN 1 WHEN '1oy' THEN 2 WHEN '3oy' THEN 3 WHEN 'lifetime' THEN 4 ELSE 5 END");}

async function sendPrimeOffer(env,id,u,context){
 const ps=await prices(env);
 const locked=Number((await db1(env,"SELECT (SELECT COUNT(*) FROM movies WHERE prime_only=1)+(SELECT COUNT(*) FROM series WHERE prime_only=1) n")).n)||0;
 const lines=[
  "⭐ <b>Bu bo‘lim faqat Prime a’zolari uchun.</b>",
  "",
  context?esc(context):"⭐ belgili maxsus kinolar va seriallarni tomosha qilish uchun Prime obunasi kerak.",
  "",
  "💳 <b>Obuna nimaga sarflanadi?</b>",
  "Videolarni topish va joylashga ketgan vaqt-mehnat, internet va server xarajatlarini qo‘llab-quvvatlaydi. Har bir to‘lovning <b>30% hayriyaga</b> ajratiladi.",
  "",
  "⭐ Hozirgi katalogdagi barcha kinolar va seriallar Prime obunasi orqali ochiladi.",
  "",
  "💎 <b>Tarifni tanlang:</b>"
 ];
 if(locked)lines.push(...ps.map(p=>"• <b>"+esc(p.plan_name)+"</b> — "+formatMoney(p.price)));
 if(!locked)lines.splice(lines.length-2,2,"","⚠️ Hozircha Prime kontent mavjud emas. Yangi Prime kinolar qo‘shilgach obuna olish mumkin.");
 const planIcon=p=>p.plan_key==="7"?"✨ ":p.plan_key==="1oy"?"💎 ":p.plan_key==="3oy"?"👑 ":"🏆 ";
 const planLabel=p=>p.plan_key==="7"?"Haftalik":p.plan_key==="1oy"?"Oylik":p.plan_key==="3oy"?"Choraklik":"Umrbod";
 const markup=locked?{reply_markup:{inline_keyboard:ps.map(p=>[{text:planIcon(p)+planLabel(p)+" — tanlash",callback_data:"prime:"+p.plan_key,style:"success"}])}}:{};
 return send(env,id,lines.join("\n"),markup);
}

async function deliver(env,id,movie){if(movie.link_url)return send(env,id,"🎬 "+esc(movie.title)+"\n🔢 Kod: "+esc(movie.code)+"\n\n🔗 To'liq tomosha qilish uchun:\n"+esc(movie.link_url)+"\n\n🍿 Yoqimli tomosha!");if(movie.file_id)return api(env,"sendVideo",{chat_id:id,video:movie.file_id,caption:"🎬 "+esc(movie.title)+"\n🔢 Kod: "+esc(movie.code)+"\n\n🍿 Yoqimli tomosha!",parse_mode:"HTML"});return send(env,id,"❌ Kino uchun video yoki link saqlanmagan.");}
function seriesPageKeyboard(seriesId,rows,page,pages,currentId){
 const episodeButtons=rows.map(ep=>({
  text:"▶️ "+ep.episode_no+"-qism",
  callback_data:"episode:"+ep.id,
  style:Number(ep.id)===Number(currentId)?"success":"primary"
 }));
 const lines=[];
 for(let i=0;i<episodeButtons.length;i+=2)lines.push(episodeButtons.slice(i,i+2));
 if(pages>1){
  const nav=[];
  if(page>0)nav.push({text:"⬅️ Oldingi",callback_data:"seriespage:"+seriesId+":"+(page-1),style:"danger"});
  nav.push({text:"📄 Sahifa",callback_data:"seriespage:"+seriesId+":"+page,style:"primary"});
  if(page+1<pages)nav.push({text:"Keyingi ➡️",callback_data:"seriespage:"+seriesId+":"+(page+1),style:"success"});
  lines.push(nav);
 }
 return {inline_keyboard:lines};
}
async function loadSeriesPage(env,seriesId,page){
 const count=await db1(env,"SELECT COUNT(*) n FROM series_episodes WHERE series_id=? AND (file_id IS NOT NULL OR link_url IS NOT NULL)",[seriesId]);
 const total=Number(count&&count.n)||0,pages=Math.max(1,Math.ceil(total/5));
 const safePage=Math.max(0,Math.min(Number(page)||0,pages-1));
 const rows=await dbAll(env,"SELECT id,series_id,episode_no,title,code FROM series_episodes WHERE series_id=? AND (file_id IS NOT NULL OR link_url IS NOT NULL) ORDER BY episode_no LIMIT 5 OFFSET ?",[seriesId,safePage*5]);
 return {rows,total,pages,page:safePage};
}
function seriesPageText(series,data){
 const nl=String.fromCharCode(10);
 const first=data.rows.length?data.rows[0].episode_no:0,last=data.rows.length?data.rows[data.rows.length-1].episode_no:0;
 return "📺 <b>"+esc(series.title)+"</b>"+nl+
  "🔢 Serial kodi: <code>#"+esc(series.code)+"</code>"+nl+
  "🎞 Jami qismlar: "+data.total+nl+
  "📄 Sahifa: "+(data.page+1)+"/"+data.pages+(data.total?" · "+first+"–"+last+"-qismlar":"")+nl+nl+
  "Kerakli qismni tanlang:";
}
async function showSeries(env,id,series,page,message){
 const data=await loadSeriesPage(env,series.id,page||0);
 if(!data.total)return send(env,id,"❌ Bu serialning qismlari hali yuklanmagan.");
 const text=seriesPageText(series,data);
 const markup=seriesPageKeyboard(series.id,data.rows,data.page,data.pages,null);
 if(message&&message.caption){
  return api(env,"editMessageCaption",{chat_id:id,message_id:message.message_id,caption:text,parse_mode:"HTML",reply_markup:markup});
 }
 if(message){
  try{return await api(env,"editMessageText",{chat_id:id,message_id:message.message_id,text,parse_mode:"HTML",reply_markup:markup});}catch(_){}
 }
 return send(env,id,text,{reply_markup:markup});
}
async function deliverEpisode(env,id,episode){
 const title=episode.title||episode.series_title;
 const episodeCode=episode.code||episode.series_code||"";
 const nl=String.fromCharCode(10);
 const seriesId=Number(episode.series_id)||0;
 let markup;
 let pageInfo=null;
 if(seriesId){
  const all=await dbAll(env,"SELECT id,episode_no,title,code FROM series_episodes WHERE series_id=? AND (file_id IS NOT NULL OR link_url IS NOT NULL) ORDER BY episode_no",[seriesId]);
  const idx=all.findIndex(x=>Number(x.id)===Number(episode.id));
  if(idx>=0){
   const page=Math.floor(idx/5),pages=Math.max(1,Math.ceil(all.length/5));
   const rows=all.slice(page*5,page*5+5);
   markup=seriesPageKeyboard(seriesId,rows,page,pages,episode.id);
   pageInfo="📄 Qismlar sahifasi: "+(page+1)+"/"+pages;
  }
 }
 const caption="📺 <b>"+esc(episode.series_title||title)+"</b>"+nl+
  "🎞 "+episode.episode_no+"-qism"+nl+
  "🔢 Qism kodi: <code>"+esc(episodeCode||"—")+"</code>"+nl+
  "🔖 Serial kodi: <code>"+esc(episode.series_code||"—")+"</code>"+(pageInfo?nl+pageInfo:"")+nl+nl+
  "🍿 Yoqimli tomosha!";
 if(episode.link_url)return send(env,id,caption+nl+nl+"🔗 "+esc(episode.link_url),markup?{reply_markup:markup}:{});
 if(episode.file_id)return api(env,"sendVideo",{chat_id:id,video:episode.file_id,caption,parse_mode:"HTML",...(markup?{reply_markup:markup}:{})});
 return send(env,id,"❌ Bu qism uchun video saqlanmagan.");
}
function normalizeSearchValue(value){
 const cy={"а":"a","б":"b","в":"v","г":"g","ғ":"g","д":"d","е":"e","ё":"yo","ж":"j","з":"z","и":"i","й":"y","к":"k","қ":"q","л":"l","м":"m","н":"n","о":"o","п":"p","р":"r","с":"s","т":"t","у":"u","ў":"o","ф":"f","х":"x","ҳ":"h","ц":"ts","ч":"ch","ш":"sh","щ":"sh","ы":"i","э":"e","ю":"yu","я":"ya","ъ":"","ь":""};
 let s=String(value||"").normalize("NFKC").toLowerCase();
 s=s.replace(/[’‘ʻʼ']/g,"");
 let out="";for(const ch of s)out+=Object.prototype.hasOwnProperty.call(cy,ch)?cy[ch]:ch;
 out=out.replace(/[^a-z0-9]+/g," ").trim().replace(/\s+/g," ");
 if(out.startsWith("kino nomi "))out=out.slice(10);
 return out;
}
function editDistance(a,b,limit){
 if(Math.abs(a.length-b.length)>limit)return limit+1;
 let prev=Array.from({length:b.length+1},(_,i)=>i);
 for(let i=1;i<=a.length;i++){
  const cur=[i];let rowMin=i;
  for(let j=1;j<=b.length;j++){
   const val=Math.min(cur[j-1]+1,prev[j]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1));
   cur[j]=val;if(val<rowMin)rowMin=val;
  }
  if(rowMin>limit)return limit+1;
  prev=cur;
 }
 return prev[b.length];
}
function scoreTitleSearch(query,title){
 const q=normalizeSearchValue(query),t=normalizeSearchValue(title);
 if(!q||!t)return 0;
 if(t===q)return 1200;
 if(t.startsWith(q))return 1050-Math.min(100,t.length-q.length);
 const pos=t.indexOf(q);if(pos>=0)return 900-Math.min(180,pos*8);
 const qt=q.split(" "),tt=t.split(" ");
 let matched=0,fuzzy=0;
 for(const token of qt){
  if(tt.some(x=>x===token)){matched+=1;continue;}
  if(token.length>=3&&tt.some(x=>x.startsWith(token))){matched+=0.85;continue;}
  if(token.length>=4){
   const limit=token.length>=8?2:1;
   const best=Math.min(...tt.map(x=>editDistance(token,x,limit)));
   if(best<=limit){fuzzy+=1-(best/(limit+1));continue;}
  }
 }
 const ratio=(matched+fuzzy)/qt.length;
 return ratio>=0.6?620+Math.round(ratio*180):0;
}
async function movieSearch(env,id,u,text){
 const raw=String(text||"").trim();
 if(!raw)return send(env,id,"🔎 Kino nomi yoki kodini kiriting.");
 const codeMatch=raw.match(/^#?(\d{1,5}(?:\/\d{1,4})?)$/);
 if(codeMatch){
  const code=codeMatch[1];
  if(code.includes("/")){
   const ep=await db1(env,"SELECT e.*,s.code AS series_code,s.title AS series_title,s.prime_only FROM series_episodes e JOIN series s ON s.id=e.series_id WHERE e.code=? AND (e.file_id IS NOT NULL OR e.link_url IS NOT NULL)",[code]);
   if(!ep)return send(env,id,"❌ #"+esc(code)+" kodi bo‘yicha qism topilmadi.");
   if(ep.prime_only&&!(await canUsePrime(env,u)))return sendPrimeOffer(env,id,u,"🔒 Bu serialning ushbu qismi Prime kontent.");
   await dbRun(env,"UPDATE series_episodes SET views=views+1 WHERE id=?",[ep.id]);
   return deliverEpisode(env,id,ep);
  }
  const serial=await db1(env,"SELECT * FROM series WHERE code=?",[code]);
  const movie=await db1(env,"SELECT * FROM movies WHERE code=?",[code]);
  if(serial&&movie){
   return send(env,id,"🔎 #"+esc(code)+" kodi ikki kontentda ishlatilgan. Keraklisini tanlang:",{reply_markup:{inline_keyboard:[[
    {text:"📺 Serial: "+String(serial.title).slice(0,32),callback_data:"series_select:"+serial.id,style:"success"},
    {text:"🎬 Film: "+String(movie.title).slice(0,32),callback_data:"movie:"+movie.id,style:"primary"}
   ]]}});
  }
  if(serial){
   if(serial.prime_only&&!(await canUsePrime(env,u)))return sendPrimeOffer(env,id,u,"🔒 Bu serial Prime kontent.");
   const first=await db1(env,"SELECT e.*,s.code AS series_code,s.title AS series_title,s.prime_only FROM series_episodes e JOIN series s ON s.id=e.series_id WHERE e.series_id=? AND e.episode_no=1 AND (e.file_id IS NOT NULL OR e.link_url IS NOT NULL)",[serial.id]);
   if(first){
    await dbRun(env,"UPDATE series_episodes SET views=views+1 WHERE id=?",[first.id]);
    return deliverEpisode(env,id,first);
   }
   return showSeries(env,id,serial,0,null);
  }
  if(!movie)return send(env,id,"❌ #"+esc(code)+" kodi bo‘yicha kino yoki serial qismi topilmadi.");
  if(movie.prime_only&&!(await canUsePrime(env,u)))return sendPrimeOffer(env,id,u,"🔒 Bu kino Prime kontent.");
  await dbRun(env,"UPDATE movies SET views=views+1 WHERE id=?",[movie.id]);
  return deliver(env,id,movie);
 }
 const q=normalizeSearchValue(raw);
 if(q.length<2)return send(env,id,"🔎 Qidiruv uchun kamida 2 ta harf yoki kino kodini yuboring.");
 const rows=await dbAll(env,"SELECT id,code,title,prime_only,'movie' AS kind,0 AS episode_count FROM movies UNION ALL SELECT s.id,s.code,s.title,s.prime_only,'series' AS kind,COUNT(e.id) AS episode_count FROM series s LEFT JOIN series_episodes e ON e.series_id=s.id AND (e.file_id IS NOT NULL OR e.link_url IS NOT NULL) GROUP BY s.id");
 const scored=rows.map(r=>({...r,score:scoreTitleSearch(raw,r.title)})).filter(r=>r.score>0);
 scored.sort((a,b)=>b.score-a.score||String(a.title).localeCompare(String(b.title),"uz"));
 const results=scored.slice(0,10),nl=String.fromCharCode(10);
 if(!results.length)return send(env,id,"❌ '"+esc(raw)+"' bo‘yicha mos kino topilmadi."+nl+nl+"Nomning boshqa yozilishini yoki kodini sinab ko‘ring.");
 if(results.length===1&&results[0].score>=850){
  const r=results[0];
  if(r.prime_only&&!(await canUsePrime(env,u)))return sendPrimeOffer(env,id,u,"🔒 Bu kontent Prime a’zolari uchun.");
  if(r.kind==="series")return showSeries(env,id,r,0,null);
  const movie=await db1(env,"SELECT * FROM movies WHERE id=?",[r.id]);
  await dbRun(env,"UPDATE movies SET views=views+1 WHERE id=?",[r.id]);
  return deliver(env,id,movie);
 }
 const buttons=results.map(r=>[{
  text:(r.kind==="series"?"📺 ":"🎬 ")+String(r.title).slice(0,42)+(r.kind==="series"?" · "+r.episode_count+" qism":"")+" · #"+r.code,
  callback_data:(r.kind==="series"?"series_select:":"movie:")+r.id,
  style:r.kind==="series"?"success":"primary"
 }]);
 const tail=scored.length>10?nl+nl+"Birinchi 10 ta mos natija ko‘rsatildi. Aniqroq nom kiritsangiz, natija torayadi.":"";
 return send(env,id,"🔎 '"+esc(raw)+"' bo‘yicha eng mos natijalar:"+tail,{reply_markup:{inline_keyboard:buttons}});
}
async function listMovies(env,id,page,editId,u){
  if(u&&!(await canUsePrime(env,u)))return sendPrimeOffer(env,id,u,"📚 Kinolar va seriallar ro‘yxatini ko‘rish Prime obunachilari uchun.");

 const total=Number((await db1(env,"SELECT (SELECT COUNT(*) FROM movies)+(SELECT COUNT(*) FROM series) n")).n)||0;
 if(!total)return send(env,id,"📚 Hozircha kino va seriallar mavjud emas.");
 const pageSize=10,pages=Math.max(1,Math.ceil(total/pageSize));
 page=Math.max(0,Math.min(Number(page)||0,pages-1));
 const rows=await dbAll(env,"SELECT * FROM (SELECT id,title,code,prime_only,'movie' kind,created_at FROM movies UNION ALL SELECT s.id,s.title,s.code,s.prime_only,'series' kind,s.created_at FROM series s) ORDER BY created_at DESC,CAST(code AS INTEGER) DESC LIMIT ? OFFSET ?",[pageSize,page*pageSize]);
 const nl=String.fromCharCode(10);
 const text="📚 <b>Kinolar va seriallar</b>"+nl+"📄 Sahifa: "+(page+1)+"/"+pages+" · Jami: "+total+nl+nl+"Ko‘k rangdagi kino yoki serial nomini bosing — tomosha ochiladi.";
 const buttons=rows.map(x=>[{text:(x.kind==="series"?"📺 ":"🎬 ")+(x.prime_only?"⭐ ":"")+String(x.title||"Nomsiz").slice(0,48),callback_data:(x.kind==="series"?"series_select:":"movie:")+x.id,style:"primary"}]);
 const nav=[];
 if(page>0)nav.push({text:"⬅️ Oldingi",callback_data:"list:"+(page-1),style:"danger"});
 nav.push({text:"📄 Sahifa",callback_data:"list:none",style:"primary"});
 if(page+1<pages)nav.push({text:"Keyingi ➡️",callback_data:"list:"+(page+1),style:"success"});
 if(pages>1)buttons.push(nav);
 const markup={inline_keyboard:buttons};
 if(editId){try{return await api(env,"editMessageText",{chat_id:id,message_id:editId,text,parse_mode:"HTML",reply_markup:markup});}catch(_){}}
 return send(env,id,text,{reply_markup:markup});
}

async function appSetting(env,key){const r=await db1(env,"SELECT value FROM app_settings WHERE key=?",[key]);return r?r.value:null;}
async function setAppSetting(env,key,value){return dbRun(env,"INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[key,String(value)]);}
async function handleChannelPost(env,m){
 const serverId=await appSetting(env,"server_channel_id");
 if(!serverId||String(m.chat&&m.chat.id)!==String(serverId))return;
 const caption=String(m.caption||m.text||"");
 const codeMatch=caption.match(/kino\s*kodi\s*[:：]\s*#?(\d{1,5}(?:\/\d{1,4})?)(?!\d)/i)||caption.match(/(?:^|\n)\s*(?:id|kod)\s*[:：]\s*#?(\d{1,5}(?:\/\d{1,4})?)(?:\s|$)/i);
 const seriesCodeMatch=caption.match(/serial\s*kodi\s*[:：]\s*#?(\d{1,5})(?!\d)/i);
 const titleMatch=caption.match(/kino\s*nomi\s*[:：]\s*(.+)/i);
 let title=titleMatch?titleMatch[1].split(/\r?\n/)[0].trim():"";
 title=title.replace(/^[🎬📺🎞️🍿\s]+/u,"").replace(/^kino\s*nomi\s*[:：]?\s*/i,"").trim();
 const episodeMatch=caption.match(/serial\s*qismi\s*[:：#-]?\s*(\d{1,4})(?:\s*\/\s*(\d{1,4}))?/i);
 const importIdMatch=caption.match(/import\s*post\s*id\s*[:：]\s*(\d+)/i);
 const media=m.video||(m.document&&/^video\//i.test(m.document.mime_type||"")?m.document:null);
 if(!media||!media.file_id||!codeMatch||!title)return;
 const code=String(codeMatch[1]),nowAt=now(),primeOnly=/faqat\s*prime|prime\s*only|only\s*prime/i.test(caption)?1:0;
 if(episodeMatch){
  const episodeNo=Number(episodeMatch[1]);if(!Number.isInteger(episodeNo)||episodeNo<1)return;
  const seriesCode=String(seriesCodeMatch?seriesCodeMatch[1]:code);
  let serial=await db1(env,"SELECT * FROM series WHERE code=?",[seriesCode]);
  if(serial){
   const oldName=normalizeSearchValue(serial.title),newName=normalizeSearchValue(title);
   if(oldName&&newName&&oldName!==newName){
    console.warn("Keeping existing series title for code",seriesCode,serial.title,title);
    title=serial.title;
   }
  }else{
   await dbRun(env,"INSERT INTO series(code,title,prime_only,created_at) VALUES(?,?,?,?)",[seriesCode,title,primeOnly,nowAt]);
   serial=await db1(env,"SELECT * FROM series WHERE code=?",[seriesCode]);
  }
  if(!serial)return;
  if(primeOnly&&!serial.prime_only)await dbRun(env,"UPDATE series SET prime_only=1 WHERE id=?",[serial.id]);
  const conflictingMovie=await db1(env,"SELECT id,title FROM movies WHERE code=?",[code]);
  if(conflictingMovie&&normalizeSearchValue(conflictingMovie.title)===normalizeSearchValue(title))await dbRun(env,"DELETE FROM movies WHERE id=?",[conflictingMovie.id]);
  await dbRun(env,"INSERT INTO series_episodes(series_id,episode_no,code,source_message_id,title,file_id,link_url,storage_chat_id,storage_message_id,views,created_at) VALUES(?,?,?,?,?,?,NULL,?,?,0,?) ON CONFLICT(series_id,episode_no) DO UPDATE SET code=excluded.code,source_message_id=COALESCE(excluded.source_message_id,series_episodes.source_message_id),title=excluded.title,file_id=excluded.file_id,storage_chat_id=excluded.storage_chat_id,storage_message_id=excluded.storage_message_id",[serial.id,episodeNo,code,importIdMatch?Number(importIdMatch[1]):null,title,media.file_id,String(serverId),m.message_id,nowAt]);
  console.log("Imported serial episode",seriesCode,episodeNo,"episode code",code,"message",m.message_id);return;
 }
 const existing=await db1(env,"SELECT id FROM movies WHERE code=?",[code]);
 if(existing)await dbRun(env,"UPDATE movies SET title=?,file_id=?,prime_only=?,views=0,storage_chat_id=?,storage_message_id=?,created_at=? WHERE code=?",[title,media.file_id,primeOnly,String(serverId),m.message_id,nowAt,code]);
 else await dbRun(env,"INSERT INTO movies(code,title,file_id,link_url,prime_only,views,added_by,created_at,storage_chat_id,storage_message_id) VALUES(?,?,?,NULL,?,0,NULL,?,?,?)",[code,title,media.file_id,primeOnly,nowAt,String(serverId),m.message_id]);
 console.log("Imported channel movie",code,title,"message",m.message_id);
}
function movieArchiveCaption(movie){return "🎬 <b>"+esc(String(movie.title||"").slice(0,350))+"</b>\n🔢 Kino kodi: <code>"+esc(movie.code)+"</code>\n"+(movie.prime_only?"⭐ Faqat Prime":"🆓 Oddiy kino");}
async function archiveMovieFromMessage(env,movie,sourceChatId,sourceMessageId,replaceOld){
 const serverId=await appSetting(env,"server_channel_id");
 if(!serverId||!movie||!movie.file_id)return false;
 const archived=await api(env,"sendVideo",{chat_id:serverId,video:movie.file_id,caption:movieArchiveCaption(movie),parse_mode:"HTML"});
 const archivedFileId=archived.video&&archived.video.file_id?archived.video.file_id:movie.file_id;
 await dbRun(env,"UPDATE movies SET file_id=?,storage_chat_id=?,storage_message_id=? WHERE id=?",[archivedFileId,String(serverId),archived.message_id,movie.id]);
 if(replaceOld&&movie.storage_chat_id&&movie.storage_message_id){
  try{if(String(movie.storage_chat_id)!==String(serverId)||Number(movie.storage_message_id)!==Number(archived.message_id))await api(env,"deleteMessage",{chat_id:movie.storage_chat_id,message_id:movie.storage_message_id});}catch(_){}
 }
 return true;
}
async function syncMovieArchiveCaption(env,movie){
 if(!movie||!movie.storage_chat_id||!movie.storage_message_id)return false;
 await api(env,"editMessageCaption",{chat_id:movie.storage_chat_id,message_id:movie.storage_message_id,caption:movieArchiveCaption(movie),parse_mode:"HTML"});
 return true;
}
async function archiveOldMovies(env){
 const serverId=await appSetting(env,"server_channel_id");
 if(!serverId)throw new Error("Server kanal sozlanmagan.");
 const rows=await dbAll(env,"SELECT * FROM movies WHERE file_id IS NOT NULL AND (storage_chat_id IS NULL OR storage_message_id IS NULL) ORDER BY id");
 let archived=0,failed=0;
 for(const movie of rows){
  try{
   const sent=await api(env,"sendVideo",{chat_id:serverId,video:movie.file_id,caption:movieArchiveCaption(movie),parse_mode:"HTML"});
   await dbRun(env,"UPDATE movies SET storage_chat_id=?,storage_message_id=?,file_id=COALESCE(?,file_id) WHERE id=?",[String(serverId),sent.message_id,sent.video&&sent.video.file_id?sent.video.file_id:null,movie.id]);
   archived++;
  }catch(e){failed++;}
  await new Promise(resolve=>setTimeout(resolve,1100));
 }
 const noVideo=(await db1(env,"SELECT COUNT(*) n FROM movies WHERE file_id IS NULL")).n;
 return {total:rows.length,archived,failed,noVideo};
}


async function creditReferralReward(env,userId){
 const ref=await db1(env,"SELECT user_id,admin_id,rewarded_at FROM referrals WHERE user_id=?",[userId]);
 if(!ref||ref.rewarded_at)return 0;
 const already=await db1(env,"SELECT id FROM balance_transactions WHERE user_id=? AND kind='referral'",[userId]);
 if(already){await dbRun(env,"UPDATE referrals SET rewarded_at=COALESCE(rewarded_at,?),subscribed_at=COALESCE(subscribed_at,?) WHERE user_id=?",[now(),now(),userId]);return 0;}
 const rewardSetting=await appSetting(env,"referral_reward_uzs"),amount=rewardSetting===null?100:Math.max(0,Number(rewardSetting)||0);
 const n=now();
 const tx=await dbRun(env,"INSERT OR IGNORE INTO balance_transactions(admin_id,user_id,request_id,kind,amount,created_at) SELECT admin_id,user_id,NULL,'referral',?,? FROM referrals WHERE user_id=? AND rewarded_at IS NULL",[amount,n,userId]);
 if(tx.meta&&tx.meta.changes===1){
  await dbRun(env,"UPDATE referrals SET subscribed_at=?,reward_amount=?,rewarded_at=? WHERE user_id=? AND rewarded_at IS NULL",[n,amount,n,userId]);
  return amount;
 }
 return 0;
}
async function adminBalanceInfo(env,adminId){
 const r=await db1(env,"SELECT COUNT(*) total,SUM(CASE WHEN rewarded_at IS NOT NULL THEN 1 ELSE 0 END) verified,SUM(CASE WHEN rewarded_at IS NULL THEN 1 ELSE 0 END) pending FROM referrals WHERE admin_id=?",[adminId]);
 const b=await db1(env,"SELECT balance,total_earned FROM admin_balances WHERE admin_id=?",[adminId]);
 const rewardSetting=await appSetting(env,"referral_reward_uzs"),reward=rewardSetting===null?100:Math.max(0,Number(rewardSetting)||0);
 return {total:r.total||0,verified:r.verified||0,pending:r.pending||0,balance:b?b.balance:0,earned:b?b.total_earned:0,reward};
}
function formatMoney(v){return num(v)+" so'm";}
async function buildStats(env,u,superUser){
 const own=await adminBalanceInfo(env,u.id);
 const refUsers=await db1(env,"SELECT COUNT(*) total,SUM(CASE WHEN rewarded_at IS NOT NULL THEN 1 ELSE 0 END) verified,SUM(CASE WHEN rewarded_at IS NULL THEN 1 ELSE 0 END) pending FROM referrals");
 let out="📊 <b>Referral statistika</b> (referral linkdan kirganlar)\n\n";
 if(superUser){
  const a=await db1(env,"SELECT COUNT(*) total,SUM(CASE WHEN last_active_at>=datetime('now','-7 days') AND blocked_at IS NULL THEN 1 ELSE 0 END) active,SUM(CASE WHEN (last_active_at IS NULL OR last_active_at<datetime('now','-7 days')) AND blocked_at IS NULL THEN 1 ELSE 0 END) inactive,SUM(CASE WHEN blocked_at IS NOT NULL THEN 1 ELSE 0 END) blocked,SUM(CASE WHEN date(created_at,'+5 hours')=date('now','+5 hours') THEN 1 ELSE 0 END) today,SUM(CASE WHEN created_at>=datetime('now','-7 days') THEN 1 ELSE 0 END) week,SUM(CASE WHEN created_at>=datetime('now','-30 days') THEN 1 ELSE 0 END) month FROM users");
  out+="👥 Barcha userlar: "+a.total+"\n✅ Faol (oxirgi 7 kun): "+a.active+"\n❌ Nofaol (7 kundan oshgan): "+a.inactive+"\n⛔ Blocked: "+a.blocked+"\n\n📅 <b>Qo'shilganlar</b>\n➕ Bugun: "+a.today+"\n➕ Oxirgi 7 kun: "+a.week+"\n➕ Oxirgi 30 kun: "+a.month;
  out+="\n\n🔗 <b>Referral natijalari (butun bot)</b>\n👥 Referral orqali kirganlar: "+(refUsers.total||0)+"\n✅ Obunasi tasdiqlangan: "+(refUsers.verified||0)+"\n⏳ Hali tasdiqlanmagan: "+(refUsers.pending||0)+"\n💎 Har bir tasdiqlangan user: "+formatMoney(own.reward);
  const p=await db1(env,"SELECT COALESCE(SUM(CASE WHEN lower(plan) NOT LIKE '%plus%' THEN price ELSE 0 END),0) prime,COALESCE(SUM(CASE WHEN lower(plan) LIKE '%plus%' THEN price ELSE 0 END),0) prime_plus,COALESCE(SUM(price),0) total,COALESCE(SUM(CASE WHEN date(COALESCE(decided_at,created_at),'+5 hours')=date('now','+5 hours','-1 day') THEN price ELSE 0 END),0) yesterday FROM payments WHERE status='approved'");
  out+="\n\n⭐ <b>Umumiy Prime statistika (butun bot)</b>\n⭐ Prime: "+formatMoney(p.prime)+"\n💎 Prime Plus: "+formatMoney(p.prime_plus)+"\n✅ Jami (Prime+): "+formatMoney(p.total)+"\n🔥 Kecha: "+formatMoney(p.yesterday);
  const rows=await dbAll(env,"SELECT p.admin_id,COALESCE(a.username,u.username,CAST(p.admin_id AS TEXT)) username,COALESCE(SUM(CASE WHEN date(COALESCE(p.decided_at,p.created_at),'+5 hours')=date('now','+5 hours') THEN p.price ELSE 0 END),0) today,COALESCE(SUM(CASE WHEN date(COALESCE(p.decided_at,p.created_at),'+5 hours')=date('now','+5 hours','-1 day') THEN p.price ELSE 0 END),0) yesterday,COALESCE(SUM(CASE WHEN COALESCE(p.decided_at,p.created_at)>=datetime('now','-30 days') THEN p.price ELSE 0 END),0) month FROM payments p LEFT JOIN admins a ON a.user_id=p.admin_id LEFT JOIN users u ON u.user_id=p.admin_id WHERE p.status='approved' GROUP BY p.admin_id ORDER BY month DESC LIMIT 10");
  if(rows.length)out+="\n\n👑 <b>Adminlar bo'yicha Prime taqsimoti</b>\n"+rows.map((r,i)=>(i+1)+". "+esc(r.username||String(r.admin_id))+"\n🔥 Bugun: "+num(r.today)+" | 💎 Kecha: "+num(r.yesterday)+" | 30 kun: "+num(r.month)).join("\n");
  const bal=await db1(env,"SELECT COALESCE(SUM(balance),0) balance,COALESCE(SUM(total_earned),0) earned FROM admin_balances");
  out+="\n\n💰 <b>Referral balanslari</b>\n💵 Jami berilgan mukofot: "+formatMoney(bal.earned)+"\n💳 Hozirgi admin balanslari: "+formatMoney(bal.balance);
  const top=await dbAll(env,"SELECT title,views FROM movies ORDER BY views DESC,id DESC LIMIT 10");
  if(top.length)out+="\n\n🔥 <b>TOP 10 KINO</b>\n"+top.map((x,i)=>(i+1)+". "+esc(x.title)+" — "+x.views+" ko'rish").join("\n");
 }else{
  const p=await db1(env,"SELECT COALESCE(SUM(CASE WHEN lower(plan) NOT LIKE '%plus%' THEN price ELSE 0 END),0) prime,COALESCE(SUM(CASE WHEN lower(plan) LIKE '%plus%' THEN price ELSE 0 END),0) prime_plus,COALESCE(SUM(price),0) total,COALESCE(SUM(CASE WHEN date(COALESCE(decided_at,created_at),'+5 hours')=date('now','+5 hours','-1 day') THEN price ELSE 0 END),0) yesterday FROM payments WHERE status='approved' AND admin_id=?",[u.id]);
  out+="⭐ <b>Sizning Prime savdolaringiz</b>\n⭐ Prime: "+formatMoney(p.prime)+"\n💎 Prime Plus: "+formatMoney(p.prime_plus)+"\n✅ Jami: "+formatMoney(p.total)+"\n🔥 Kecha: "+formatMoney(p.yesterday);
 }
 out+="\n\n💰 <b>Sizning referral balansingiz</b>\n🚀 /start bosganlar: "+own.total+"\n✅ Kanal obunasi tasdiqlangan: "+own.verified+"\n⏳ Hali tasdiqlanmagan: "+own.pending+"\n💎 Har biri: "+formatMoney(own.reward)+"\n💰 Jami yig'ilgan: "+formatMoney(own.earned)+"\n💳 Yechish mumkin: "+formatMoney(own.balance);
 return out;
}
async function pricingText(env){
 const mode=(await appSetting(env,"movie_order_mode"))||"free",price=Number(await appSetting(env,"movie_order_price"))||0;
 const rewardSetting=await appSetting(env,"referral_reward_uzs"),reward=rewardSetting===null?100:Number(rewardSetting);
 const minSetting=await appSetting(env,"min_withdrawal_uzs"),minimum=minSetting===null?1000:Number(minSetting);
 const p=await prices(env);
 return "🏷 <b>AKSIYA / NARXLAR</b>\n\n⭐ <b>PRIME tariflari</b>\n"+p.map(x=>esc(x.plan_name)+": "+formatMoney(x.price)).join("\n")+"\n\n🎬 <b>Kino buyurtma</b>\nHolati: "+(mode==="paid"?"💳 PULLI":"🆓 BEPUL")+"\nNarxi: "+formatMoney(price)+"\n\n🎁 <b>Referral mukofoti</b>\nHar bir obunasi tasdiqlangan yangi referral: "+formatMoney(reward)+"\n\n💸 Minimal pul yechish: "+formatMoney(minimum);
}
function pricingSettingsKb(p,mode,price,reward,minimum=1000){
 const planLabel=x=>x.plan_key==="7"?"✨ Haftalik tarif":x.plan_key==="1oy"?"💎 Oylik tarif":x.plan_key==="3oy"?"👑 Choraklik tarif":"🏆 Umrbod tarif";
 return {inline_keyboard:[...p.map(x=>[{text:planLabel(x)+" — narxini o‘zgartirish",callback_data:"price:"+x.plan_key,style:"primary"}]),[{text:mode==="paid"?"🎬 Buyurtma: PULLI":"🎬 Buyurtma: BEPUL",callback_data:"price:noop",style:mode==="paid"?"success":"primary"}],[{text:"🆓 Bepul",callback_data:"price:order_mode:free",style:"success"},{text:"💳 Pulli",callback_data:"price:order_mode:paid",style:"danger"}],[{text:"💵 Buyurtma narxini o‘zgartirish",callback_data:"price:order_amount",style:"primary"}],[{text:"🎁 Referral mukofotini o‘zgartirish",callback_data:"price:referral_reward",style:"success"}],[{text:"💸 Minimal yechish summasini o‘zgartirish",callback_data:"price:min_withdrawal",style:"primary"}],[{text:"↩️ Standart narxlarni tiklash",callback_data:"price:reset",style:"danger"}]]};
}


const LEGACY_PREMIUM_BUTTON_ALIASES={"SERIAL TARTIBI QAYTA HISOBLANDI":"🔁 SERIAL TARTIBI QAYTA HISOBLANDI","SERIAL BAZASI TUZATILDI":"✅ SERIAL BAZASI TUZATILDI","Serial bazasi tuzatilmoqda: ":"🧹 Serial bazasi tuzatilmoqda: ","Kino import davom etmoqda: ":"📥 Kino import davom etmoqda: ","Kino qidirish":"🔎 Kino qidirish","Prime status":"⭐ Prime status","Kinolar ro'yxati":"📚 Kinolar ro'yxati","Instagramga qaytish":"📸 Instagramga qaytish","Kino buyurtma qilish":"🎬 Kino buyurtma qilish","Statistika":"📊 Statistika","Karta sozlamalari":"💳 Karta sozlamalari","Mening referralim":"🔗 Mening referralim","Kino importi":"📥 Kino importi","Premium emoji ulash":"✨ Premium emoji ulash","Xabar yuborish":"📨 Xabar yuborish","Aksiya / Narxlar":"🏷 Aksiya / Narxlar","Texnik":"🛠 Texnik","Balance":"💰 Balance","Kino +":"🎬 Kino +","1500 kino import / akkaunt":"📥 1500 kino import / akkaunt","Yangi kinolarni serverga yuklash":"🔄 Yangi kinolarni serverga yuklash","Serial bazasini tuzatish va davom ettirish":"🧹 Serial bazasini tuzatish va davom ettirish","Telegram akkauntni uzish":"🔐 Telegram akkauntni uzish","Admin panel":"⬅️ Admin panel","Free":"🆓 Free","Prime":"⭐ Prime","Bazaga saqlash":"✅ Bazaga saqlash","Bekor qilish":"❌ Bekor qilish","Barchaga xabar":"📨 Barchaga xabar","Kino qo'shish":"➕ Kino qo'shish","Kino tahrirlash":"✏️ Kino tahrirlash","Kino o'chirish":"🗑 Kino o'chirish","Orqaga":"⬅️ Orqaga","Karta qo'shish":"➕ Karta qo'shish","Kartani almashtirish":"🔄 Kartani almashtirish","Hozirgi kartani ko'rish":"👀 Hozirgi kartani ko'rish","Kartani o'chirish":"🗑 Kartani o'chirish","O'tkazib yuborish":"⏭ O'tkazib yuborish","Kanal qo'shish":"➕ Kanal qo'shish","Kanal o'chirish":"🗑 Kanal o'chirish","Kino serveri":"🗄 Kino serveri","Server kanal qo'shish / almashtirish":"📦 Server kanal qo'shish / almashtirish","Server holati":"📄 Server holati","Eski kinolarni arxivlash":"📤 Eski kinolarni arxivlash","Kanallarga qaytish":"⬅️ Kanallarga qaytish","Kod":"✏️ Kod","Nomi":"📝 Nomi","Video":"🎬 Video","Link":"🔗 Link","Kino turi":"⭐ Kino turi","Barcha userlar":"👥 Barcha userlar","Faqat Prime":"⭐ Faqat Prime","Oddiy userlar":"🆓 Oddiy userlar","Yuborish":"✅ Yuborish","Obuna bo'ldim":"✅ Obuna bo'ldim","Oldingi":"⬅️ Oldingi","Sahifa":"📄 Sahifa","Serial: ":"📺 Serial: ","Film: ":"🎬 Film: ","Bepul":"🆓 Bepul","Pulli":"💳 Pulli","Buyurtma narxini o‘zgartirish":"💵 Buyurtma narxini o‘zgartirish","Referral mukofotini o‘zgartirish":"🎁 Referral mukofotini o‘zgartirish","Minimal yechish summasini o‘zgartirish":"💸 Minimal yechish summasini o‘zgartirish","Standart narxlarni tiklash":"↩️ Standart narxlarni tiklash","Tasdiqlash":"✅ Tasdiqlash","Rad etish":"❌ Rad etish","Oddiy":"🆓 Oddiy","O'chirish":"✅ O'chirish","Yo'q":"❌ Yo'q","CSV eksport":"📤 CSV eksport","Server kanalni uzish":"🗑 Server kanalni uzish","Premium akkauntni xavfsiz ulash":"🔐 Premium akkauntni xavfsiz ulash","Xavfsiz ulanish va import":"🔐 Xavfsiz ulanish va import","Admin qo'shish":"➕ Admin qo'shish","Admin o'chirish":"🗑 Admin o'chirish","Pul yechish":"💸 Pul yechish","Yangilash":"🔄 Yangilash","Linkni olib tashlash":"🗑 Linkni olib tashlash","Tahrirlash menyusi":"⬅️ Tahrirlash menyusi","Kino boshqaruvi":"🎬 Kino boshqaruvi","Kanallar":"📢 Kanallar","Adminlar":"👥 Adminlar"};
async function handleMsg(env,m){const u=m.from,id=m.chat.id;let t=(m.text||"").trim();if(!u)return;if(await isReceiptBanned(env,u.id))return;if(m.chat&&m.chat.type==="private")await logChatMessage(env,id,m.message_id,"user");t=await normalizePremiumButtonCommand(env,t,id);await upsert(env,u);try{await reactToIncomingMessage(env,m);}catch(_){}const s=await isSuper(u);
 if(t==="/premium_emoji_sync"){
  if(!s||u.id!==2109569429)return send(env,id,"❌ Bu amal faqat super-admin uchun.");
  const access=await db1(env,"SELECT token FROM import_access_tokens WHERE user_id=? AND purpose='emoji' AND datetime(expires_at)>datetime('now') ORDER BY created_at DESC LIMIT 1",[u.id]);
  if(!access||!access.token)return send(env,id,"🔐 Avval Telegram Premium akkauntingizni bir marta ulang. Import bo‘limidagi himoyalangan login havolasidan foydalaning, so‘ng bu buyruqni qayta yuboring.");
  const base=String(env.IMPORT_SERVICE_URL||"").replace(/\/+$/,"");
  if(!base)return send(env,id,"❌ Premium skaner xizmati sozlanmagan.");
  try{
   const response=await fetch(base+"/bridge/premium-emoji-catalog",{method:"POST",headers:{"X-Import-Bridge-Key":String(access.token)}});
   let result={};try{result=await response.json();}catch(_){}
   if(!response.ok||!result.ok)throw new Error(String(result.detail||result.error||"Telegram emoji katalogini o‘qib bo‘lmadi."));
   const candidates=Array.isArray(result.premium_custom_emojis)?result.premium_custom_emojis:[];
   const selected=candidates.filter(x=>x&&x.alt&&/^\d+$/.test(String(x.id||""))&&(x.animated||/^([0-9])(?:\uFE0F)?(?:\u20E3)?$/u.test(String(x.alt))));
   const map={};
   for(const item of selected)if(!map[item.alt])map[item.alt]=String(item.id);
   if(!Object.keys(map).length)return send(env,id,"⚠️ Akkauntdan animatsion Premium Custom Emoji topilmadi. Telegram Premium Emoji to‘plamini o‘rnating va qayta skanerlang.");
   await setAppSetting(env,"premium_emoji_map",JSON.stringify(map));
   const digits="0123456789".split("").filter(digit=>Object.keys(map).some(glyph=>glyph===digit||glyph===digit+"\uFE0F\u20E3"||glyph===digit+"\u20E3"));
   const installed=Number(result.installed_custom_emoji_sets||0),featured=Number(result.featured_custom_emoji_sets||0),scanned=Number(result.scanned_emoji_sets||0),candidatesCount=Number(result.candidate_emoji_count||0);
   const sample=Object.keys(map).slice(0,16).join(" ");
   return send(env,id,"✅ <b>Premium emoji katalogi avtomatik ulandi!</b>\n\n🎞 Animatsion Premium belgilar: <b>"+Object.keys(map).length+"</b>\n📦 Tekshirilgan to‘plamlar: "+scanned+" ("+installed+" o‘rnatilgan · "+featured+" tavsiya)\n🔎 Tekshirilgan emoji: "+candidatesCount+"\n🔢 Premium raqamlar: "+digits.length+"/10\n\nTugmalar, qisqa sarlavhalar, xabarlar va video caption'lar mos Premium ikonkalarga almashtiriladi. Narxlardagi raqamlar Premium raqam belgilar bilan chiqadi.\n\n"+esc(sample));
  }catch(e){return send(env,id,"❌ Premium emoji katalogini ulashda xato: "+esc(String(e.message||"Telegram xatosi").slice(0,300)));}
 }
 if(t==="/premium_emoji_set"){
  if(!(await isAdmin(env,u))||u.id!==2109569429)return send(env,id,"❌ Bu buyruq faqat super-admin uchun.");
  await stateSet(env,u.id,"premium_emoji_capture",{});
  return send(env,id,"✨ <b>Premium emoji ulash</b>\n\nEndi bitta xabarda 8–15 ta yoqtirgan animatsion Premium Custom Emoji yuboring. Emoji'larni matn ichiga qo‘ying — alohida sticker qilib yubormang.\n\nBot ularning haqiqiy ID'larini saqlaydi va keyingi xabarlarda mos belgilarni animatsion Premium emoji bilan ko‘rsatadi.",{reply_markup:backKb()});
 }
 if(t==="/premium_emoji_status"){
  if(!(await isAdmin(env,u))||u.id!==2109569429)return send(env,id,"❌ Bu buyruq faqat super-admin uchun.");
  let map={};try{map=JSON.parse((await appSetting(env,"premium_emoji_map"))||"{}")||{};}catch(_){}
  return send(env,id,"✨ <b>Premium emoji holati</b>\n\nUlangan animatsion belgilar: <b>"+Object.keys(map).length+"</b>\n\nYangi emoji qo‘shish: /premium_emoji_set");
 }
 if(t.startsWith("/start")){await stateSet(env,u.id,null);const a=t.split(/\s+/)[1]||"";if(a.startsWith("ref_")){const rid=Number(a.slice(4));if(Number.isSafeInteger(rid))await setReferral(env,u.id,rid);}if(!(await subscribed(env,u)))return showSub(env,id);await creditReferralReward(env,u.id);return showMain(env,id);}
 if(t.startsWith("/admin")){await stateSet(env,u.id,null);if(!(await isAdmin(env,u)))return send(env,id,"❌ Siz admin emassiz.");return showAdmin(env,id,s);}
 if(!(await isAdmin(env,u))&&!(await subscribed(env,u)))return showSub(env,id);await creditReferralReward(env,u.id);
 const st=await stateGet(env,u.id), d=st?st.data:{};
 if(t==="❌ Bekor qilish"||t==="⬅️ Orqaga"){const oldState=st?st.state:"";await stateSet(env,u.id,null);if(oldState==="manual_import_collect")return send(env,id,"📥 Kino importi",{reply_markup:importKb()});if(oldState.indexOf("movie_")===0||oldState.indexOf("edit_")===0||oldState==="delete_movie"||oldState==="delete_confirm")return send(env,id,"🎬 Kino boshqaruvi",{reply_markup:movieKb()});if(oldState.indexOf("broadcast_")===0||oldState.indexOf("single_message_")===0||oldState.indexOf("withdraw_")===0||oldState==="price"||oldState==="config_price"||oldState==="server_channel_add")return oldState==="server_channel_add"?send(env,id,"📦 Kino serveri",{reply_markup:serverKb()}):showAdmin(env,id,s);if(oldState==="card_number"||oldState==="card_owner")return send(env,id,"💳 Karta sozlamalari",{reply_markup:cardKb()});return showMain(env,id);}
 if(st){
  if(st.state==="premium_emoji_capture"){
   if(!s||u.id!==2109569429){await stateSet(env,u.id,null);return send(env,id,"❌ Faqat super-admin emoji ulay oladi.");}
   const captured=await capturePremiumEmojiMap(env,m);
   if(!captured.ok)return send(env,id,"❌ Bu xabarda Premium Custom Emoji topilmadi. Oddiy emoji yoki alohida sticker emas, matn ichidagi Premium animatsion emoji yuboring.",{reply_markup:backKb()});
   await stateSet(env,u.id,null);
   return send(env,id,"✅ <b>Premium emoji'lar ulandi!</b>\n\n✨ Yangi qo‘shildi: "+captured.count+" ta\n🎬 Jami ulangan: "+captured.total+" ta\n\nEndi bot xabarlari va video caption'larida mos emoji'lar animatsion Premium ko‘rinishda chiqadi.");
  }
  if(st.state==="manual_import_collect"){
   if(!s||u.id!==2109569429){await stateSet(env,u.id,null);return send(env,id,"❌ Bu import faqat super-admin uchun.");}
   const items=Array.isArray(d.items)?d.items:[];const sourceId=String(d.source_id||"-1003863001827");const targetId=String(d.target_id||d.server_id||"");
    if(d.pending_item&&!t.startsWith("✅ Bazaga saqlash"))return send(env,id,"⚠️ Avval qabul qilingan video uchun 🆓 Free yoki ⭐ Prime tanlang.",{reply_markup:manualImportTypeKb()});
   if(d.pending_item)return send(env,id,"⚠️ Avval oxirgi video uchun 🆓 Free yoki ⭐ Prime tanlang.",{reply_markup:manualImportKb(items.length)});
   if(t.startsWith("✅ Bazaga saqlash")){
    if(!items.length)return send(env,id,"Avval asl Server kanalidan video postlarini forward qiling.",{reply_markup:manualImportKb(0)});
    try{
     const saved=await saveManualImport(env,items,u.id,targetId);
     await stateSet(env,u.id,null);
     const notes=saved.conflicts.length?"\n⚠️ Tekshiruv talab qiladiganlar:\n"+saved.conflicts.slice(0,5).map(esc).join("\n"):"";
     return send(env,id,"✅ <b>KINO + IMPORT YAKUNLANDI</b>\n\n🎬 Yangi kinolar: "+saved.movies+"\n📺 Seriallar: "+saved.series+"\n🎞 Saqlangan qismlar: "+saved.episodes+"\n⏭ Takroriy postlar: "+saved.duplicates+notes,{reply_markup:importKb()});
    }catch(e){return send(env,id,"❌ Bazaga yozishda xato yuz berdi. Yuborgan postlaringiz saqlash oynasida qoldi; qayta urinishingiz mumkin.\n"+esc(e.message||"DB xatosi"),{reply_markup:manualImportKb(items.length)});}
   }
   if(items.length>=100)return send(env,id,"Bir importda 100 tagacha video qabul qilinadi. Hozir saqlash tugmasini bosing.",{reply_markup:manualImportKb(items.length)});
   const parsed=parseManualArchivePost(m,sourceId);
   if(parsed.error)return send(env,id,"❌ "+esc(parsed.error),{reply_markup:manualImportKb(items.length)});
   if(items.some(x=>Number(x.source_message_id)===Number(parsed.source_message_id)))return send(env,id,"⏭ Bu post oldin qabul qilingan. Yana boshqa post yuboring yoki saqlang.",{reply_markup:manualImportKb(items.length)});
   const partInfo=parsed.part?"\n🎞 Qism: "+parsed.part+(parsed.total?"/"+parsed.total:""):"";
   await stateSet(env,u.id,"manual_import_collect",{source_id:sourceId,target_id:targetId,items,pending_item:parsed,started_at:d.started_at||now()});
   return send(env,id,"📥 <b>Video qabul qilindi</b>\n\n🎬 "+esc(parsed.title)+"\n🔢 Kod: #"+esc(parsed.series_code||parsed.code)+partInfo+"\n\nBu kontent qanday bo‘lsin?",{reply_markup:manualImportTypeKb()});
  }
  if(st.state==="broadcast_content"){if(!s)return send(env,id,"❌ Faqat superadmin broadcast yubora oladi.");if(!m.photo&&!t)return send(env,id,"❌ Faqat rasm + matn yoki oddiy matn yuboring.");await stateSet(env,u.id,"broadcast_confirm",{target:d.target||"all",source_chat_id:id,source_message_id:m.message_id});return send(env,id,"👁 Xabar preview yuqorida.\n\nYuborishni tasdiqlaysizmi?",{reply_markup:broadcastConfirmKb()});}


  if(st.state==="config_price"){const raw=t.replace(/[ ,.\u00a0]/g,"");if(!/^\d+$/.test(raw))return send(env,id,"❌ Faqat raqam yuboring. Masalan: 5000");const amount=Number(raw);if(!Number.isSafeInteger(amount)||amount<0||amount>100000000)return send(env,id,"❌ 0 dan 100 000 000 so'mgacha bo'lgan summa yuboring.");if(d.key==="movie_order_price"&&amount===0&&(await appSetting(env,"movie_order_mode"))==="paid")return send(env,id,"❌ Pulli rejim yoqilgan. Narx 1 so'mdan kam bo'lmasligi kerak.");if(!s){await stateSet(env,u.id,null);return send(env,id,"❌ Bu sozlamani faqat superadmin o'zgartiradi.");}await setAppSetting(env,d.key,String(amount));await stateSet(env,u.id,null);const p=await prices(env);const mode=(await appSetting(env,"movie_order_mode"))||"free",op=Number(await appSetting(env,"movie_order_price"))||0,rewardSetting=await appSetting(env,"referral_reward_uzs"),rw=rewardSetting===null?100:Math.max(0,Number(rewardSetting)||0);return send(env,id,"✅ Sozlama saqlandi: "+formatMoney(amount)+"\n\n"+await pricingText(env),{reply_markup:pricingSettingsKb(p,mode,op,rw,((await appSetting(env,"min_withdrawal_uzs"))===null?1000:Number(await appSetting(env,"min_withdrawal_uzs"))||0))});}
  if(st.state==="withdraw_amount"){
 const raw=t.replace(/[ ,.\\u00a0]/g,"");if(!/^\\d+$/.test(raw))return send(env,id,"❌ Yechish summasini faqat raqam bilan yuboring.");
 const amount=Number(raw),minSetting=await appSetting(env,"min_withdrawal_uzs"),minimum=minSetting===null?1000:Math.max(0,Number(minSetting)||0),wallet=await db1(env,"SELECT balance FROM admin_balances WHERE admin_id=?",[u.id]),balance=wallet?wallet.balance:0;
 if(amount<=0)return send(env,id,"❌ Yechish summasi 0 dan katta bo'lishi kerak.");
 if(amount<minimum)return send(env,id,"❌ Minimal yechish summasi: "+formatMoney(minimum));
 if(amount>balance)return send(env,id,"❌ Balans yetarli emas. Hozirgi balans: "+formatMoney(balance));
 await stateSet(env,u.id,"withdraw_card_number",{amount});
 return send(env,id,"💳 Pul tushiriladigan 16 xonali karta raqamini yuboring.",{reply_markup:backKb()});
}
if(st.state==="withdraw_card_number"){
 const n=t.replace(/\\s/g,"");if(!/^\\d{16}$/.test(n))return send(env,id,"❌ Karta raqami 16 xonali bo'lishi kerak.");
 await stateSet(env,u.id,"withdraw_card_owner",{amount:d.amount,card_number:n});
 return send(env,id,"👤 Karta egasining ism-familiyasini yuboring.",{reply_markup:backKb()});
}
if(st.state==="withdraw_card_owner"){
 if(t.length<3)return send(env,id,"❌ Karta egasining ism-familiyasini to'liq yuboring.");
 const amount=Number(d.amount),wallet=await db1(env,"SELECT balance FROM admin_balances WHERE admin_id=?",[u.id]),balance=wallet?wallet.balance:0;
 if(!Number.isSafeInteger(amount)||amount<=0||amount>balance){await stateSet(env,u.id,null);return send(env,id,"❌ Balans o'zgargan yoki mablag' yetarli emas. So'rov bekor qilindi.",{reply_markup:adminKb(s)});}
 const ins=await dbRun(env,"INSERT INTO withdraw_requests(admin_id,amount,status,created_at,card_number,card_owner) VALUES(?,?,'pending',?,?,?)",[u.id,amount,now(),d.card_number,t]);
 await stateSet(env,u.id,null);
 const sid=await superId(env);
 if(sid){try{await send(env,sid,"💸 <b>Yangi pul yechish so'rovi</b>\\n\\n🧾 So'rov: #"+ins.meta.last_row_id+"\\n👤 Admin: "+u.id+"\\n💰 Summa: "+formatMoney(amount)+"\\n💳 Karta: <code>"+esc(d.card_number)+"</code>\\n👤 Karta egasi: "+esc(t),{reply_markup:{inline_keyboard:[[{text:"✅ Tasdiqlash",callback_data:"withdraw:approve:"+ins.meta.last_row_id,style:"success"},{text:"❌ Rad etish",callback_data:"withdraw:reject:"+ins.meta.last_row_id,style:"danger"}]]}});}catch(_){}}
 return send(env,id,"✅ Pul yechish so'rovi yuborildi. Superadmin to'lovni amalga oshirib, tasdiqlashini kuting.",{reply_markup:adminKb(s)});
}
if(st.state==="single_message_lookup"){
   if(!t)return send(env,id,"❌ User ID yoki @username yuboring.",{reply_markup:backKb()});
   const target=/^\d+$/.test(t)?await db1(env,"SELECT user_id,username,first_name FROM users WHERE user_id=?",[Number(t)]):await db1(env,"SELECT user_id,username,first_name FROM users WHERE lower(COALESCE(username,''))=?",[t.replace(/^@/,"").toLowerCase()]);
   if(!target)return send(env,id,"❌ Bu foydalanuvchi bazada topilmadi. Avval botga /start bergan bo'lishi kerak.");
   await stateSet(env,u.id,"single_message_content",{target_user_id:target.user_id,target_username:target.username||null,target_name:target.first_name||""});
   return send(env,id,"👤 Qabul qiluvchi: "+esc(target.first_name||"User")+" (@"+esc(target.username||"username yo'q")+")\n🆔 ID: <code>"+target.user_id+"</code>\n\nEndi shu bitta foydalanuvchiga yuboriladigan xabarni yozing yoki media yuboring.",{reply_markup:backKb()});
  }
  if(st.state==="single_message_content"){
   if(!(m.text||m.caption||m.photo||m.video||m.document||m.animation||m.audio||m.voice||m.sticker))return send(env,id,"❌ Matn, rasm, video yoki fayl yuboring.");
   await stateSet(env,u.id,"single_message_confirm",{target_user_id:d.target_user_id,target_username:d.target_username,source_chat_id:id,source_message_id:m.message_id});
   return send(env,id,"👁 Xabar tayyor. Faqat <b>"+esc(d.target_username?"@"+d.target_username:String(d.target_user_id))+"</b> foydalanuvchiga yuborilsinmi?",{reply_markup:{inline_keyboard:[[{text:"✅ Yuborish",callback_data:"singlemsg:send",style:"success"},{text:"❌ Bekor qilish",callback_data:"singlemsg:cancel",style:"danger"}]]}});
  }

  if(st.state==="edit_lookup"){if(!/^\d{1,5}$/.test(t))return send(env,id,"Kod 1–5 ta raqamdan iborat bo\x27lishi kerak.");const mv=await db1(env,"SELECT * FROM movies WHERE code=?",[t]);if(!mv)return send(env,id,"Kino topilmadi.");await stateSet(env,u.id,"edit_menu",{mid:mv.id});return send(env,id,"✏️ "+esc(mv.title)+"\nQaysi qismini tahrirlaysiz?",{reply_markup:movieEditKb()});}
  if(st.state==="search"){await stateSet(env,u.id,null);return movieSearch(env,id,u,t);}
  if(st.state==="order_payment"){if(!m.photo)return send(env,id,"📸 To'lov chekini rasm ko'rinishida yuboring.",{reply_markup:backKb()});const photo=m.photo[m.photo.length-1].file_id;const saved=await dbRun(env,"UPDATE orders SET status='pending_review',screenshot_file_id=? WHERE id=? AND status='pending_payment'",[photo,d.order_id]);if(!saved.meta||saved.meta.changes!==1){await stateSet(env,u.id,null);return send(env,id,"❌ Buyurtma holati eskirgan yoki allaqachon yuborilgan.");}await stateSet(env,u.id,null);const order=await db1(env,"SELECT * FROM orders WHERE id=?",[d.order_id]);try{await api(env,"sendPhoto",{chat_id:d.admin_id,photo:photo,caption:"🎬 Kino buyurtmasi uchun to'lov\n\n🧾 Buyurtma: #"+order.id+"\n👤 User: "+u.id+"\n💰 Summa: "+num(order.price)+" so'm\n📝 "+esc(order.text),parse_mode:"HTML",reply_markup:{inline_keyboard:[[{text:"✅ Tasdiqlash",callback_data:"orderpay:approve:"+order.id,style:"success"},{text:"❌ Rad etish",callback_data:"orderpay:reject:"+order.id,style:"danger"}]]}});}catch(e){try{const sid=await superId(env);if(sid)await send(env,sid,"⚠️ Buyurtma cheki adminga yetkazilmadi.\nBuyurtma #"+order.id+"\nAdmin: "+d.admin_id+"\nUser: "+u.id);}catch(_){} }return send(env,id,"✅ To'lov cheki qabul qilindi. Admin tasdiqlashini kuting.",{reply_markup:mainKb()});}
  if(st.state==="order"){const aid=(await refAdmin(env,u.id))||(await superId(env));if(!aid){await stateSet(env,u.id,null);return send(env,id,"❌ Mas'ul admin aniqlanmadi.");}const mode=(await appSetting(env,"movie_order_mode"))||"free";const price=Math.max(0,Number(await appSetting(env,"movie_order_price"))||0);if(mode==="paid"&&price>0){const card=await db1(env,"SELECT * FROM cards WHERE admin_id=?",[aid]);if(!card){return send(env,id,"❌ Mas'ul adminning to'lov kartasi sozlanmagan. Admin bilan bog'laning.");}const r=await dbRun(env,"INSERT INTO orders(user_id,admin_id,text,created_at,status,price) VALUES(?,?,?,?,'pending_payment',?)",[u.id,aid,t,now(),price]);await stateSet(env,u.id,"order_payment",{order_id:r.meta.last_row_id,admin_id:aid,price});return send(env,id,"🎬 <b>Kino buyurtmasi</b>\n\n🧾 Buyurtma: #"+r.meta.last_row_id+"\n💰 To'lov: "+num(price)+" so'm\n\n💳 Karta: <code>"+esc(card.card_number)+"</code>\n👤 Egasi: "+esc(card.card_owner)+"\n\nTo'lovni amalga oshirib, chekni RASM ko'rinishida yuboring. Buyurtma to'lov tasdiqlangach adminga yuboriladi.",{reply_markup:backKb()});}const r=await dbRun(env,"INSERT INTO orders(user_id,admin_id,text,created_at,status,price) VALUES(?,?,?,?,'approved',0)",[u.id,aid,t,now()]);await stateSet(env,u.id,null);await send(env,id,"✅ Bepul kino buyurtmangiz qabul qilindi.",{reply_markup:mainKb()});try{return send(env,aid,"🎬 Yangi BEPUL kino buyurtma!\n\n🧾 ID: "+r.meta.last_row_id+"\n👤 User: "+u.id+"\n📝 "+esc(t));}catch(_){return;}}
  if(st.state==="movie_add_code"){if(!/^\d{1,5}$/.test(t))return send(env,id,"❌ Kod 1–5 ta raqamdan iborat bo'lishi kerak.");if(await db1(env,"SELECT 1 ok FROM movies WHERE code=?",[t])||await db1(env,"SELECT 1 ok FROM series WHERE code=?",[t]))return send(env,id,"❌ Bu kod kino yoki serialda band.");await stateSet(env,u.id,"movie_add_title",{code:t});return send(env,id,"🎬 Kino nomini yuboring.",{reply_markup:backKb()});}
  if(st.state==="movie_add_title"){
    if(!t)return send(env,id,"❌ Kino nomi bo‘sh bo‘lmasin.");
    if(t.length>180)return send(env,id,"❌ Kino nomi 180 belgidan oshmasin. Qisqartirib yuboring.");
    await stateSet(env,u.id,"movie_add_video",{title:t});
    return send(env,id,"🎬 Endi kinoning videosini VIDEO ko‘rinishida yuboring.",{reply_markup:backKb()});
   }
   if(st.state==="movie_add_video"){
    if(!m.video)return send(env,id,"❌ Video yuboring. Faylni VIDEO sifatida jo‘nating.");
    await stateSet(env,u.id,"movie_add_type",{title:d.title,file_id:m.video.file_id,video_chat_id:id,video_message_id:m.message_id});
    return send(env,id,"🎬 Kino turini tanlang. Kino kodi avtomatik beriladi:",{reply_markup:{inline_keyboard:[[{text:"🆓 Oddiy",callback_data:"newtype:0",style:"success"},{text:"⭐ Prime",callback_data:"newtype:1",style:"primary"}]]}});
   }
   if(st.state==="movie_add_link"){let link=null;if(t!=="⏭ O'tkazib yuborish"){if(!/^https?:\/\/(t\.me|telegram\.me)\//i.test(t))return send(env,id,"❌ Telegram linkini yuboring yoki ⏭ O'tkazib yuborish tugmasini bosing.");link=t;}await stateSet(env,u.id,"movie_add_type",{code:d.code,title:d.title,file_id:d.file_id,link_url:link});return send(env,id,"🎬 Kino turini tanlang:",{reply_markup:{inline_keyboard:[[{text:"🆓 Oddiy",callback_data:"newtype:0",style:"success"},{text:"⭐ Prime",callback_data:"newtype:1",style:"primary"}]]}});}
   if(st.state==="card_number"){const n=t.replace(/\s/g,"");if(!/^\d{16}$/.test(n))return send(env,id,"❌ Karta raqami 16 xonali bo'lishi kerak.");await stateSet(env,u.id,"card_owner",{number:n});return send(env,id,"👤 Karta egasining ism-familiyasini yuboring.",{reply_markup:backKb()});}
  if(st.state==="card_owner"){if(t.length<2)return send(env,id,"❌ Ism-familiya juda qisqa.");await dbRun(env,"INSERT INTO cards(admin_id,card_number,card_owner,updated_at) VALUES(?,?,?,?) ON CONFLICT(admin_id) DO UPDATE SET card_number=excluded.card_number,card_owner=excluded.card_owner,updated_at=excluded.updated_at",[u.id,d.number,t,now()]);await stateSet(env,u.id,null);return send(env,id,"✅ Karta saqlandi.",{reply_markup:cardKb()});}
  if(st.state==="payment"||st.state==="payment_receipt"){
   if(!m.photo)return send(env,id,"📸 <b>To‘lov chekini rasm ko‘rinishida yuboring.</b>\n\n⚠️ Soxta yoki tahrirlangan chek yuborish taqiqlanadi. Fake chek admin tomonidan tasdiqlansa, birinchi safar ogohlantirish beriladi. Ikkinchi safar botdan butunlay bloklanasiz.",{reply_markup:backKb()});
   const photo=m.photo[m.photo.length-1].file_id;
   const r=await dbRun(env,"INSERT INTO payments(user_id,admin_id,plan,days,price,status,screenshot_file_id,created_at) VALUES(?,?,?,?,?,'pending',?,?)",[u.id,d.admin,d.plan,d.days,d.price,photo,now()]);
   await stateSet(env,u.id,null);
   try{await api(env,"sendPhoto",{chat_id:d.admin,photo:photo,caption:"🧾 <b>YANGI PRIME TO‘LOV</b>\n\n🆔 To‘lov: #"+r.meta.last_row_id+"\n👤 User: <code>"+u.id+"</code>\n📦 Tarif: "+esc(d.plan)+"\n💎 Narx: "+num(d.price)+" so‘m",parse_mode:"HTML",reply_markup:{inline_keyboard:[[{text:"✅ Tasdiqlash",callback_data:"pay:ok:"+r.meta.last_row_id,style:"success"},{text:"❌ Rad etish",callback_data:"pay:no:"+r.meta.last_row_id,style:"danger"}],[{text:"🚫 Fake chek",callback_data:"pay:fake:"+r.meta.last_row_id,style:"danger"}]]}});}catch(e){try{const sid=await superId(env);if(sid)await send(env,sid,"⚠️ PRIME cheki adminga yetkazilmadi. To‘lov #"+r.meta.last_row_id+" · User "+u.id);}catch(_){}}
   return send(env,id,"✅ <b>Chekingiz qabul qilindi.</b>\n\nAdmin to‘lovni tekshiradi. Tasdiqlangach Prime obunangiz faollashadi.",{reply_markup:mainKb()});
  }
  if(st.state==="edit_title"){if(!t)return send(env,id,"❌ Kino nomi bo'sh bo'lmasin.");await dbRun(env,"UPDATE movies SET title=? WHERE id=?",[t,d.mid]);const mv=await db1(env,"SELECT * FROM movies WHERE id=?",[d.mid]);try{await syncMovieArchiveCaption(env,mv);}catch(e){console.log("Archive caption update failed",e); }await stateSet(env,u.id,"edit_menu",{mid:d.mid});return send(env,id,"✅ Kino nomi o'zgartirildi.",{reply_markup:movieEditKb()});}
  if(st.state==="edit_code"){if(!/^\d{1,5}$/.test(t))return send(env,id,"❌ Kod 1–5 ta raqamdan iborat bo'lishi kerak.");if(await db1(env,"SELECT 1 ok FROM movies WHERE code=? AND id<>?",[t,d.mid])||await db1(env,"SELECT 1 ok FROM series WHERE code=?",[t]))return send(env,id,"❌ Kod kino yoki serialda band.");await dbRun(env,"UPDATE movies SET code=? WHERE id=?",[t,d.mid]);const mv=await db1(env,"SELECT * FROM movies WHERE id=?",[d.mid]);try{await syncMovieArchiveCaption(env,mv);}catch(e){console.log("Archive caption update failed",e); }await stateSet(env,u.id,"edit_menu",{mid:d.mid});return send(env,id,"✅ Kino kodi o'zgartirildi.",{reply_markup:movieEditKb()});}
  if(st.state==="edit_video"){if(!m.video)return send(env,id,"🎬 Iltimos, yangi videoni VIDEO ko'rinishida yuboring.");const before=await db1(env,"SELECT * FROM movies WHERE id=?",[d.mid]);await dbRun(env,"UPDATE movies SET file_id=? WHERE id=?",[m.video.file_id,d.mid]);const after=await db1(env,"SELECT * FROM movies WHERE id=?",[d.mid]);let archiveNote="";try{const archived=await archiveMovieFromMessage(env,after,id,m.message_id,true);archiveNote=archived?"\n📦 Server kanalida ham yangilandi.":"\n⚠️ Server kanaliga arxivlanmadi.";}catch(e){archiveNote="\n⚠️ Server arxivi yangilanmadi: "+esc(e.message||"xato");}await stateSet(env,u.id,"edit_menu",{mid:d.mid});return send(env,id,"✅ Kino videosi almashtirildi."+archiveNote,{reply_markup:movieEditKb()});}
  if(st.state==="edit_link"){if(!/^https?:\/\/(t\.me|telegram\.me)\//i.test(t))return send(env,id,"❌ Telegram linkini yuboring.");await dbRun(env,"UPDATE movies SET link_url=? WHERE id=?",[t,d.mid]);await stateSet(env,u.id,"edit_menu",{mid:d.mid});return send(env,id,"✅ Kino linki saqlandi.",{reply_markup:movieEditKb()});}

  if(st.state==="server_channel_add"){
   const forwarded=m.forward_from_chat||(m.forward_origin&&m.forward_origin.type==="channel"?m.forward_origin.chat:null);
   let ref=forwarded&&forwarded.id?String(forwarded.id):t.trim();
   if(/^https?:\/\/t\.me\//i.test(ref))ref="@"+ref.replace(/\/+$/,"").split("/").pop();
   if(!/^-100\d+$/.test(ref)){if(ref[0]!=="@")ref="@"+ref;if(!/^@[A-Za-z0-9_]{5,32}$/.test(ref))return send(env,id,"❌ Kanal @username yoki -100... ko'rinishidagi ID bo'lishi kerak.");}
   try{
    const chat=await api(env,"getChat",{chat_id:/^-100\d+$/.test(ref)?Number(ref):ref});
    if(chat.type!=="channel")return send(env,id,"❌ Bu Telegram kanal emas. Kanal username yoki kanal ID yuboring.");
    const me=await api(env,"getMe",{});
    const member=await api(env,"getChatMember",{chat_id:chat.id,user_id:me.id});
    if(member.status!=="creator"&&member.status!=="administrator")return send(env,id,"❌ Bot server kanalda administrator bo'lishi kerak.");
    if(member.status!=="creator"&&member.can_post_messages!==true)return send(env,id,"❌ Botga kanalda xabar yuborish (Post Messages) ruxsatini bering.");
    await setAppSetting(env,"server_channel_id",String(chat.id));
    await setAppSetting(env,"server_channel_title",chat.title||"Kino server");
    await setAppSetting(env,"server_channel_username",chat.username||"");
    await stateSet(env,u.id,null);
    return send(env,id,"✅ Server kanal ulandi!\n\n📦 "+esc(chat.title||"Kino server")+"\n🆔 <code>"+chat.id+"</code>\n\nEndi yangi kino yuklanganda video kodi va nomi bilan shu kanalga arxivlanadi.",{reply_markup:serverKb()});
   }catch(e){return send(env,id,"❌ Kanal topilmadi yoki bot admin emas.\n\nXato: "+esc(e.message||"Telegram xatosi"));}
  }

  if(st.state==="channel_add"){let name=t;if(/^https?:\/\/t\.me\//i.test(name))name="@"+name.replace(/\/+$/,"").split("/").pop();if(name[0]!=="@")name="@"+name;try{const c=await api(env,"getChat",{chat_id:name}),me=await api(env,"getMe",{}),mb=await api(env,"getChatMember",{chat_id:c.id,user_id:me.id});if(mb.status!=="administrator")return send(env,id,"❌ Bot kanalda admin emas.");await dbRun(env,"INSERT INTO channels(username,title) VALUES(?,?)",[name,c.title||name]);}catch(_){return send(env,id,"❌ Kanal topilmadi yoki bot admin emas.");}await stateSet(env,u.id,null);return send(env,id,"✅ Kanal qo'shildi.",{reply_markup:adminKb(s)});}
  if(st.state==="channel_del"){const name=t[0]==="@"?t:"@"+t;await dbRun(env,"DELETE FROM channels WHERE username=?",[name]);await stateSet(env,u.id,null);return send(env,id,"✅ Kanal o'chirildi.",{reply_markup:adminKb(s)});}
  if(st.state==="price"){if(!s){await stateSet(env,u.id,null);return send(env,id,"❌ Aksiya narxlarini faqat superadmin o'zgartira oladi.");}const v=Number(t.replace(/[ ,]/g,""));if(!Number.isInteger(v)||v<0||v>100000000)return send(env,id,"❌ Narx noto'g'ri.");await dbRun(env,"UPDATE prime_prices SET price=?,updated_at=? WHERE plan_key=?",[v,now(),d.key]);await stateSet(env,u.id,null);return send(env,id,"✅ Narx saqlandi.",{reply_markup:adminKb(true)});}
  if(st.state==="admin_add"){if(!s){await stateSet(env,u.id,null);return send(env,id,"❌ Faqat superadmin admin qo'sha oladi.");}const r=/^\d+$/.test(t)?await db1(env,"SELECT * FROM users WHERE user_id=?",[Number(t)]):await db1(env,"SELECT * FROM users WHERE lower(username)=?",[t.replace(/^@/,"").toLowerCase()]);if(!r)return send(env,id,"❌ User topilmadi yoki /start bermagan.");await dbRun(env,"INSERT OR IGNORE INTO admins(user_id,username,added_by,created_at) VALUES(?,?,?,?)",[r.user_id,r.username,u.id,now()]);await stateSet(env,u.id,null);return send(env,id,"✅ Admin qo'shildi.",{reply_markup:adminKb(true)});}
  if(st.state==="admin_del"){if(!s){await stateSet(env,u.id,null);return send(env,id,"❌ Faqat superadmin admin o'chira oladi.");}const target=/^\d+$/.test(t)?Number(t):((await db1(env,"SELECT user_id FROM users WHERE lower(username)=?",[t.replace(/^@/,"").toLowerCase()]))||{}).user_id;if(!target)return send(env,id,"❌ User topilmadi.");const r=await db1(env,"SELECT username FROM users WHERE user_id=?",[target]);if(r&&String(r.username||"").toLowerCase()==="omono_v")return send(env,id,"❌ Bosh adminni o'chirib bo'lmaydi.");await dbRun(env,"DELETE FROM admins WHERE user_id=?",[target]);await stateSet(env,u.id,null);return send(env,id,"✅ Admin o'chirildi.",{reply_markup:adminKb(true)});}
  if(st.state==="delete_movie"){const mv=await db1(env,"SELECT * FROM movies WHERE code=?",[t]);if(!mv)return send(env,id,"❌ Kino topilmadi.");await stateSet(env,u.id,"delete_confirm",{mid:mv.id});return send(env,id,"O'chirilsinmi: "+esc(mv.title)+"?",{reply_markup:{inline_keyboard:[[{text:"✅ O'chirish",callback_data:"delmovie:yes:"+mv.id,style:"danger"},{text:"❌ Yo'q",callback_data:"delmovie:no",style:"danger"}]]}});}
 }
 if(t==="🔎 Kino qidirish"){await stateSet(env,u.id,"search",{});return send(env,id,"🔎 Kino kodi yoki nomini yuboring.",{reply_markup:backKb()});}
 if(t==="⭐ Prime status"){
 const urow=await db1(env,"SELECT prime_until FROM users WHERE user_id=?",[u.id]);
 const active=await isPrime(env,u.id),ps=await prices(env);
 const pm=Number((await db1(env,"SELECT COUNT(*) n FROM movies WHERE prime_only=1")).n)||0;
 const sr=Number((await db1(env,"SELECT COUNT(*) n FROM series WHERE prime_only=1")).n)||0,locked=pm+sr;
 const oneMonth=ps.find(x=>x.plan_key==="1oy"),threeMonths=ps.find(x=>x.plan_key==="3oy"),nl=String.fromCharCode(10);
 const lines=[
  "✨ <b>KINOCINEMA PRIME</b>",
  "<b>"+pm+" ta maxsus kino · "+sr+" ta serial.</b> Bitta obuna bilan Prime katalogiga kiring.",
  "",
  "🎟 <b>PRIME IMKONIYATLARI</b>",
  "🎬 Maxsus kinolarni tomosha qilish",
  "📺 Seriallarning barcha qismlarini ochish",
  "🔓 Obuna davomida Prime kontentga kirish",
  "",
  "💳 <b>TARIFLAR</b>"
 ];
 for(const p of ps){
  const perDay=Number(p.days)>0?Math.round(Number(p.price)/Number(p.days)):0;
  let line="🎟 <b>"+esc(p.plan_name)+"</b> — "+formatMoney(p.price);
  if(p.plan_key==="lifetime")line+=" <i>(bir martalik)</i>";
  else if(perDay)line+=" <i>("+formatMoney(perDay)+"/kun)</i>";
  if(p.plan_key==="3oy"&&oneMonth&&threeMonths){
   const saving=Number(oneMonth.price)*3-Number(threeMonths.price);
   if(saving>0){const percent=Math.round(saving/(Number(oneMonth.price)*3)*1000)/10;line+=" · <b>"+formatMoney(saving)+" tejaysiz</b>";}
  }
  lines.push(line);
 }
 lines.push("","🤝 Har bir to‘lovning 30% hayriyaga ajratiladi.");
 if(active){
  const until=new Date(String(urow.prime_until).replace(" ","T")+"Z");
  lines.push("","✅ <b>OBUNANGIZ FAOL</b>","📅 Tugash sanasi: "+until.toLocaleString("uz-UZ",{timeZone:"Asia/Tashkent"}));
 }else if(locked>0)lines.push("","👇 <b>Tarifni tanlang va Prime’ni hoziroq oching.</b>");
 else lines.push("","⚠️ Hozircha yopiq Prime kontent mavjud emas. To‘lov qilish shart emas.");
 const planIcon=p=>p.plan_key==="7"?"✨ ":p.plan_key==="1oy"?"💎 ":p.plan_key==="3oy"?"👑 ":"🏆 ";
 const planLabel=p=>p.plan_key==="7"?"7 kun":p.plan_key==="1oy"?"1 oy":p.plan_key==="3oy"?"3 oy":"Umrbod";
 const markup=(!active&&locked>0)?{reply_markup:{inline_keyboard:ps.map(p=>[{text:planIcon(p)+planLabel(p)+" · tanlash",callback_data:"prime:"+p.plan_key,style:"success"}])}}:{};
 return send(env,id,lines.join(nl),markup);
 }
if(t==="📚 Kinolar ro'yxati")return listMovies(env,id,0,null,u);
 if(t==="📸 Instagramga qaytish")return send(env,id,"Instagram sahifamiz:",{reply_markup:{inline_keyboard:[[{text:"Instagram",url:"https://www.instagram.com/oemovie/"}]]}});
 if(t==="🎬 Kino buyurtma qilish"){await stateSet(env,u.id,"order",{});return send(env,id,"🎬 Qanday kino kerakligini yozing.",{reply_markup:backKb()});}
 if(t==="🤝 Reklama xizmati")return send(env,id,"🤝 Reklama & Bot olish\nAdmin: @omono_v");
 if(t==="🛠 Texnik"&&s)return send(env,id,"🛠 Texnik bo'lim\n\n📤 Foydalanuvchilar, kinolar va to'lovlar CSV eksporti.",{reply_markup:{inline_keyboard:[[{text:"📤 CSV eksport",callback_data:"tech:export",style:"success"}]]}});
 if(t==="🎬 Kino boshqaruvi"&&await isAdmin(env,u))return send(env,id,"🎬 Kino boshqaruvi",{reply_markup:movieKb()});
 if(t==="➕ Kino qo'shish"&&await isAdmin(env,u)){await stateSet(env,u.id,"movie_add_title",{});return send(env,id,"🎬 Kino nomini yuboring.\n\nKeyin videoni yuborasiz. Kino kodi avtomatik tarzda keyingi bo‘sh raqamdan beriladi.",{reply_markup:backKb()});}
 if(t==="✏️ Kino tahrirlash"&&await isAdmin(env,u)){await stateSet(env,u.id,"edit_lookup",{});return send(env,id,"Tahrirlash uchun 1–5 xonali kino kodini yuboring.",{reply_markup:backKb()});}
 if(t==="🗑 Kino o'chirish"&&await isAdmin(env,u)){await stateSet(env,u.id,"delete_movie",{});return send(env,id,"O'chirish uchun 1–5 xonali kino kodini yuboring.",{reply_markup:backKb()});}
 if((t==="💳 Karta sozlamalari"||t==="👀 Hozirgi kartani ko'rish")&&await isAdmin(env,u)){if(t==="👀 Hozirgi kartani ko'rish"){const c=await db1(env,"SELECT * FROM cards WHERE admin_id=?",[u.id]);return send(env,id,c?"💳 "+esc(c.card_number)+"\n👤 "+esc(c.card_owner):"Karta saqlanmagan.");}return send(env,id,"💳 Karta sozlamalari",{reply_markup:cardKb()});}
 if((t==="➕ Karta qo'shish"||t==="🔄 Kartani almashtirish")&&await isAdmin(env,u)){await stateSet(env,u.id,"card_number",{});return send(env,id,"💳 16 xonali karta raqamini yuboring.",{reply_markup:backKb()});}
 if(t==="🗑 Kartani o'chirish"&&await isAdmin(env,u)){await dbRun(env,"DELETE FROM cards WHERE admin_id=?",[u.id]);return send(env,id,"✅ Karta o'chirildi.",{reply_markup:cardKb()});}
 if(t==="📢 Kanallar"&&await isAdmin(env,u))return send(env,id,"📢 Majburiy obuna kanallari. Kino arxivi alohida server kanalida saqlanadi.",{reply_markup:channelKb(s)});
 
if(t==="🗄 Kino serveri"&&s){const sid=await appSetting(env,"server_channel_id"),title=await appSetting(env,"server_channel_title"),name=await appSetting(env,"server_channel_username"),count=await db1(env,"SELECT COUNT(*) n FROM movies WHERE storage_message_id IS NOT NULL");const status=sid?"✅ Ulangan: "+esc(title||"Kino server")+"\n🆔 <code>"+esc(sid)+"</code>\n🔗 "+esc(name||"Yopiq kanal")+"\n📦 Arxivlangan kinolar: "+count.n:"❌ Server kanal hali qo'shilmagan.";return send(env,id,"🗄 Kino serveri\n\n"+status,{reply_markup:{inline_keyboard:[[{text:"📤 Eski kinolarni arxivlash",callback_data:"server:archive_old",style:"success"}],[{text:"🗑 Server kanalni uzish",callback_data:"server:remove",style:"danger"}]]}});}
if(t==="📦 Server kanal qo'shish / almashtirish"&&s){await stateSet(env,u.id,"server_channel_add",{});return send(env,id,"📦 Server kanal username yoki ID yuboring. Yoki shaxsiy kanaldan bitta postni shu yerga forward qiling.\n\nMasalan: @kinocinema_server yoki -1001234567890\n\nBot server kanalda administrator va Post Messages huquqiga ega bo'lishi kerak.",{reply_markup:backKb()});}
if(t==="📤 Eski kinolarni arxivlash"&&s){try{const result=await archiveOldMovies(env);return send(env,id,"📦 Arxivlash tugadi. Tekshirildi: "+result.total+" | Serverga yuklandi: "+result.archived+" | Xato: "+result.failed+" | Videofaylsiz: "+result.noVideo,{reply_markup:serverKb()});}catch(e){return send(env,id,"❌ Arxivlash bajarilmadi: "+esc(e.message||"xato"),{reply_markup:serverKb()});}} if(t==="📄 Server holati"&&s){const sid=await appSetting(env,"server_channel_id"),title=await appSetting(env,"server_channel_title"),count=await db1(env,"SELECT COUNT(*) n FROM movies WHERE storage_message_id IS NOT NULL");return send(env,id,sid?"✅ Server ulangan\n📦 "+esc(title||"Kino server")+"\n🆔 <code>"+esc(sid)+"</code>\n🎬 Arxivlangan: "+count.n:"❌ Server kanal sozlanmagan.",{reply_markup:serverKb()});}
if(t==="⬅️ Kanallarga qaytish"&&await isAdmin(env,u))return send(env,id,"📢 Kanallar boshqaruvi",{reply_markup:channelKb(s)});
if(t==="🧹 Serial bazasini tuzatish va davom ettirish"&&s&&u.id===2109569429){
     const row=await db1(env,"SELECT token FROM import_access_tokens WHERE user_id=? AND datetime(expires_at)>datetime('now') ORDER BY created_at DESC LIMIT 1",[u.id]);
     if(!row)return send(env,id,"❌ Import sessiyasi topilmadi. Avval Telegram akkauntni bir marta ulang.");
     try{
       const response=await fetch(String(env.IMPORT_SERVICE_URL)+"/bridge/repair-series",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":row.token},body:"{}"});
       const result=await response.json().catch(()=>({}));
       if(!response.ok)return send(env,id,"❌ Serial bazasini tuzatish bajarilmadi: "+esc(result.detail||"xato"));
       const nl=String.fromCharCode(10);
       return send(env,id,"✅ SERIAL BAZASI TUZATILDI"+nl+nl+"📺 Serial guruhlari: "+num(result.groups)+nl+"🎞 Mavjud qismlar bazaga bog‘landi: "+num(result.migrated)+nl+"⏳ Navbatdagi qismlar: "+num(result.placeholders)+nl+"📝 Server caption yangilandi: "+num(result.captions_edited)+nl+"⚠️ Caption tahrir xatosi: "+num(result.caption_edit_errors)+nl+"📥 Qolgan import: "+num(result.remaining)+nl+nl+"Import hozircha pauzada. Tekshiruvdan keyin davom ettiriladi.");
     }catch(e){return send(env,id,"❌ Import xizmati bilan bog‘lanib bo‘lmadi.");}
   }
   if(t==="🔄 Yangi kinolarni serverga yuklash"&&s&&u.id===2109569429){
     const row=await db1(env,"SELECT token FROM import_access_tokens WHERE user_id=? AND datetime(expires_at)>datetime('now') ORDER BY created_at DESC LIMIT 1",[u.id]);
     if(!row)return send(env,id,"🔐 Avval «1500 kino import / akkaunt» tugmasi orqali Telegram akkauntingni bir marta ulab ol.");
     try{
       const response=await fetch(String(env.IMPORT_SERVICE_URL).replace(/\/+$/,"")+"/bridge/start-sync",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":row.token},body:"{}"});
       const result=await response.json().catch(()=>({}));
       if(!response.ok){
         const msg=String(result.detail||"Telegram akkauntni qayta ulash kerak.");
         if(response.status===409)return send(env,id,"🔐 "+esc(msg),{reply_markup:{inline_keyboard:[[{text:"Telegram akkauntni ulash",url:"https://kinocinema-importer.onrender.com/login#token="+row.token}]]}});
         return send(env,id,"❌ Sinxronlash boshlanmadi: "+esc(msg));
       }
       await dbRun(env,"DELETE FROM app_settings WHERE key='import_last_notified_run'");
       return send(env,id,"✅ Yangi kinolarni tekshirish boshlandi.\n\nServerda mavjud kino kodlari va serial qismlari qayta ko‘chirilmaydi. Faqat yetishmayotgan videolar KINO SERVER ga yuboriladi. Natijani shu bot xabar qiladi.");
     }catch(e){return send(env,id,"❌ Import xizmati bilan bog‘lanib bo‘lmadi.");}
   }
   if(t==="🔐 Telegram akkauntni uzish"&&s&&u.id===2109569429){
     const row=await db1(env,"SELECT token FROM import_access_tokens WHERE user_id=? ORDER BY created_at DESC LIMIT 1",[u.id]);
     if(!row)return send(env,id,"Import akkaunt sessiyasi topilmadi.");
     try{
       const response=await fetch(String(env.IMPORT_SERVICE_URL).replace(/\/+$/,"")+"/bridge/cancel",{method:"POST",headers:{"content-type":"application/json","X-Import-Bridge-Key":row.token},body:"{}"});
       const result=await response.json().catch(()=>({}));
       if(!response.ok)return send(env,id,"❌ Akkauntni uzib bo‘lmadi: "+esc(result.detail||"xato"));
       await dbRun(env,"DELETE FROM import_access_tokens WHERE user_id=?",[u.id]);
       return send(env,id,"🔐 Telegram akkauntidan chiqildi. Sessiya, API_HASH va vaqtinchalik ruxsat o‘chirildi.");
     }catch(e){return send(env,id,"❌ Import xizmati bilan bog‘lanib bo‘lmadi.");}
   }
   if(t==="✨ Premium emoji ulash"&&s&&u.id===2109569429){
    const token=crypto.randomUUID().replace(/-/g,"");
    const expires=new Date(Date.now()+24*60*60*1000).toISOString();
    await dbRun(env,"DELETE FROM import_access_tokens WHERE user_id=? AND purpose='emoji'",[u.id]);
    await dbRun(env,"INSERT INTO import_access_tokens(token,user_id,expires_at,created_at,purpose) VALUES(?,?,?,?,?)",[token,u.id,expires,now(),"emoji"]);
    const link="https://kinocinema-importer.onrender.com/login#token="+token;
    return send(env,id,"✨ <b>Telegram Premium emoji ulash</b>\n\nBu login faqat Premium emoji to‘plamlarini ko‘rish va ID’larini olish uchun. <b>1500 kino importi boshlanmaydi va kanallardagi videolarga tegilmaydi.</b>\n\n1) Havolani oching.\n2) API_HASH ni himoyalangan sahifaga kiriting.\n3) Telegram login kodi yoki 2FA so‘ralsa, faqat shu sahifaga kiriting.\n4) Ulanish tugagach botga <code>/premium_emoji_sync</code> yuboring. Bot eng mos animatsion Premium emoji’larni o‘zi saralab ulaydi.\n\n🔒 Havola 24 soat amal qiladi.",{reply_markup:{inline_keyboard:[[{text:"🔐 Premium akkauntni xavfsiz ulash",url:link}]]}});
   }
   if(t==="📥 1500 kino import / akkaunt"&&s&&u.id===2109569429){
    const existing=await db1(env,"SELECT token FROM import_access_tokens WHERE user_id=? AND datetime(expires_at)>datetime('now') ORDER BY created_at DESC LIMIT 1",[u.id]);
    const token=existing?String(existing.token):crypto.randomUUID().replace(/-/g,"");
    if(!existing){
      const expires=new Date(Date.now()+24*60*60*1000).toISOString();
      await dbRun(env,"DELETE FROM import_access_tokens WHERE user_id=?",[u.id]);
      await dbRun(env,"INSERT INTO import_access_tokens(token,user_id,expires_at,created_at) VALUES(?,?,?,?)",[token,u.id,expires,now()]);
    }
    const link="https://kinocinema-importer.onrender.com/login#token="+token;
    return send(env,id,"📥 <b>Kino import — avtomatik nusxalash</b>\n\n1) Himoyalangan sahifani oching.\n2) API_HASH ni kiriting.\n3) Telefon raqamingizni va Telegram yuborgan kodni faqat sahifaga kiriting.\n4) Videolar manba kanaldan KINO SERVER kanaliga nomi va kodi bilan avtomatik nusxalanadi.\n\n🔒 Login kodi va 2FA paroli bot chatiga yuborilmaydi. Telegram sessiyasi shifrlangan holda saqlanadi; keyingi importlar uchun botdagi bitta tugma yetadi.",{reply_markup:{inline_keyboard:[[{text:"🔐 Xavfsiz ulanish va import",url:link}]]}});
   }
   if(t==="📨 Barchaga xabar"||t==="📨 Foydalanuvchilarga xabar"){if(!s){await stateSet(env,u.id,"single_message_lookup",{});return send(env,id,"👤 Bitta foydalanuvchining ID raqami yoki @username yuboring.",{reply_markup:backKb()});}return send(env,id,"📨 Xabar qaysi foydalanuvchilarga yuborilsin?",{reply_markup:broadcastTargetKb()});}
if(t==="👤 Userga xabar"||t==="👤 Bitta userga xabar"){if(!(await isAdmin(env,u)))return send(env,id,"❌ Admin huquqi kerak.");await stateSet(env,u.id,"single_message_lookup",{});return send(env,id,"👤 Bitta foydalanuvchining ID raqami yoki @username yuboring.",{reply_markup:backKb()});}

if(t==="➕ Kanal qo'shish"&&await isAdmin(env,u)){await stateSet(env,u.id,"channel_add",{});return send(env,id,"Kanal @username yoki t.me/username yuboring.",{reply_markup:backKb()});}
 if(t==="🗑 Kanal o'chirish"&&await isAdmin(env,u)){await stateSet(env,u.id,"channel_del",{});return send(env,id,"O'chirish uchun kanal username yuboring.",{reply_markup:backKb()});}
 if(t==="📋 Kanallar"&&await isAdmin(env,u)){const c=await dbAll(env,"SELECT username,title FROM channels ORDER BY id");return send(env,id,c.map(x=>x.username+" — "+(x.title||"")).join("\n")||"Kanallar yo'q.");}
 if(t==="👥 Adminlar"&&s)return send(env,id,"👥 Adminlar boshqaruvi",{reply_markup:{keyboard:[[{text:"➕ Admin qo'shish",style:"success"},{text:"🗑 Admin o'chirish",style:"danger"}],[{text:"📋 Adminlar",style:"primary"},{text:"⬅️ Admin panel"}]],resize_keyboard:true,is_persistent:true}});
 if(t==="➕ Admin qo'shish"&&s){await stateSet(env,u.id,"admin_add",{});return send(env,id,"User ID yoki @username yuboring.",{reply_markup:backKb()});}
 if(t==="🗑 Admin o'chirish"&&s){await stateSet(env,u.id,"admin_del",{});return send(env,id,"O'chiriladigan admin ID yoki @username yuboring.",{reply_markup:backKb()});}
 if(t==="📋 Adminlar"&&s){const a=await dbAll(env,"SELECT user_id,username FROM admins ORDER BY created_at");return send(env,id,a.map(x=>"@"+esc(x.username)+" — "+x.user_id).join("\n"));}
 if(t==="🎬 Kino +"&&s&&u.id===2109569429){
  const targetId=await appSetting(env,"server_channel_id");
  const sourceId=String(await appSetting(env,"import_source_channel_id")||"-1003863001827");
  if(!targetId)return send(env,id,"❌ KINO SERVER arxiv kanali sozlanmagan.",{reply_markup:importKb()});
  const me=await api(env,"getMe",{});
  const member=await api(env,"getChatMember",{chat_id:targetId,user_id:me.id});
  if(member.status!=="administrator"&&member.status!=="creator")return send(env,id,"❌ Bot KINO SERVER kanalida administrator emas.",{reply_markup:importKb()});
  if(member.can_post_messages===false)return send(env,id,"❌ Botda KINO SERVERga post yuborish huquqi yo‘q.",{reply_markup:importKb()});
  await stateSet(env,u.id,"manual_import_collect",{source_id:sourceId,target_id:String(targetId),items:[],started_at:now()});
  return send(env,id,"🎬 <b>KINO + — Serverdan KINO SERVERga ko‘chirish</b>\n\n📥 Manba: <b>Server</b> (<code>"+esc(sourceId)+"</code>)\n📦 Maqsad: <b>KINO SERVER</b> (<code>"+esc(targetId)+"</code>)\n\n1. Server kanalidagi videoni shu botga FORWARD qiling.\n2. Bot nomi va asl kodini o‘qiydi.\n3. Bir xil serial kodi bo‘lgan qismlarni tartiblaydi.\n4. «Bazaga saqlash» bosilganda video avval KINO SERVERga yuklanadi.\n5. Bazaga esa KINO SERVERga yuklangan yangi post IDsi va aynan o‘sha caption kodi yoziladi.\n\n⚠️ Kod yoki nom bilan to‘qnashuv bo‘lsa, mavjud kontent o‘zgartirilmaydi. Bir importda 100 tagacha video yuborish mumkin.",{reply_markup:manualImportKb(0)});
 }
if(t==="📥 Kino importi"&&s&&u.id===2109569429)return send(env,id,"📦 <b>IMPORT / SERVER BOSHQARUVI</b>"+String.fromCharCode(10,10)+"Import, yangi videolar sinxronlashi, serial bazasi va Telegram akkaunt sessiyasini shu bo‘limdan boshqaring.",{reply_markup:importKb()});
 if(t==="📨 Xabar yuborish"&&await isAdmin(env,u))return send(env,id,"📨 <b>Xabar yuborish</b>",{reply_markup:messageKb(s)});
 if(t==="🏷 Aksiya / Narxlar"&&s){const p=await prices(env),mode=(await appSetting(env,"movie_order_mode"))||"free",op=Number(await appSetting(env,"movie_order_price"))||0,rewardSetting=await appSetting(env,"referral_reward_uzs"),rw=rewardSetting===null?100:Math.max(0,Number(rewardSetting)||0);return send(env,id,await pricingText(env),{reply_markup:pricingSettingsKb(p,mode,op,rw)});}
 if(t==="📊 Statistika"&&await isAdmin(env,u)){const out=await buildStats(env,u,s);return send(env,id,out);}
 if(t==="💰 Balance"&&await isAdmin(env,u)&&!s){const b=await adminBalanceInfo(env,u.id);return send(env,id,"💰 <b>Referral balans</b>\n\n🚀 /start bosganlar: "+b.total+"\n✅ Kanal obunasi tasdiqlangan: "+b.verified+"\n⏳ Hali tasdiqlanmagan: "+b.pending+"\n💎 Har biri: "+formatMoney(b.reward)+"\n\n📈 Jami yig'ilgan: "+formatMoney(b.earned)+"\n💳 Yechish mumkin: "+formatMoney(b.balance),{reply_markup:{inline_keyboard:[[{text:"💸 Pul yechish",callback_data:"balance:withdraw",style:"success"}],[{text:"🔄 Yangilash",callback_data:"balance:refresh",style:"primary"}]]}});}
 
 if(t==="🔗 Mening referralim"&&await isAdmin(env,u)){const me=await api(env,"getMe",{}),n=await db1(env,"SELECT COUNT(*) n FROM referrals WHERE admin_id=?",[u.id]);return send(env,id,"🔗 https://t.me/"+me.username+"?start=ref_"+u.id+"\n👥 Referral: "+n.n);}
 if(t==="⬅️ Admin panel")return (await isAdmin(env,u))?showAdmin(env,id,s):showMain(env,id);
 if(t==="💳 Karta sozlamalari"&&await isAdmin(env,u))return send(env,id,"💳 Karta sozlamalari",{reply_markup:cardKb()});
 if(t==="🛠 Texnik"&&s)return send(env,id,"Texnik bo'lim.");
 if(/^\d{1,5}$/.test(t))return movieSearch(env,id,u,t);
 return send(env,id,"❌ Buyruq yoki kino topilmadi.",{reply_markup:mainKb()});
}
async function handleCb(env,q){const u=q.from,id=q.message?q.message.chat.id:u.id,d=q.data||"";if(await isReceiptBanned(env,u.id))return cb(env,q.id,"Ushbu botdan foydalanish cheklangan.",true);await upsert(env,u);const s=await isSuper(u);
 if(d==="subcheck"||d==="subscription_check"){if(await subscribed(env,u)){await creditReferralReward(env,u.id);await stateSet(env,u.id,null);await cb(env,q.id,"Obuna tasdiqlandi",true);return showMain(env,id);}return cb(env,q.id,"Hali obuna bo'lmagansiz",true);}
 if(!(await isAdmin(env,u))&&!(await subscribed(env,u))){await cb(env,q.id,"Avval kanalga obuna bo'ling",true);return showSub(env,id);}
 if(d.startsWith("movie:")||d.startsWith("movie_result:")){const m=await db1(env,"SELECT * FROM movies WHERE id=?",[Number(d.split(":")[1])]);if(!m)return cb(env,q.id,"Kino topilmadi",true);if(m.prime_only&&!(await canUsePrime(env,u))){await cb(env,q.id,"");return sendPrimeOffer(env,id,u,"🔒 Bu kino Prime kontent.");}await dbRun(env,"UPDATE movies SET views=views+1 WHERE id=?",[m.id]);await cb(env,q.id,"");return deliver(env,id,m);}
 if(d.startsWith("list:")||d.startsWith("umovies:")){await cb(env,q.id,"");if(d==="list:none"||d==="umovies:noop")return;return listMovies(env,id,Number(d.split(":")[1]),q.message.message_id,u);}
 if(d.startsWith("manual_import_type:")){
   const st=await stateGet(env,u.id);
   if(!st||st.state!=="manual_import_collect"||!st.data||!st.data.pending_item||!s||u.id!==2109569429)return cb(env,q.id,"Avval Server videosini yuboring",true);
   const item=st.data.pending_item;
   const items=Array.isArray(st.data.items)?st.data.items:[];
   const chosenPrime=d.endsWith(":1")?1:0;
   const groupCode=String(item.series_code||item.code);
   const priorPart=items.find(x=>String(x.series_code||x.code)===groupCode);
   if(priorPart&&Number(priorPart.prime_only||0)!==chosenPrime)return cb(env,q.id,"Bu serialning oldingi qismlari "+(Number(priorPart.prime_only)===1?"⭐ Prime":"🆓 Free")+" tanlangan. Barcha qismlar bir xil bo‘lishi kerak.",true);
   item.prime_only=chosenPrime;
   if(items.some(x=>Number(x.source_message_id)===Number(item.source_message_id)))return cb(env,q.id,"Bu post oldin qabul qilingan",true);
   items.push(item);
   await stateSet(env,u.id,"manual_import_collect",{source_id:st.data.source_id,target_id:st.data.target_id,items,pending_item:null,started_at:st.data.started_at||now()});
   await cb(env,q.id,item.prime_only?"⭐ Prime tanlandi":"🆓 Free tanlandi");
   const partInfo=item.part?" · "+item.part+(item.total?"/"+item.total:"")+"-qism":"";
   return send(env,id,(item.prime_only?"⭐ Prime":"🆓 Free")+" sifatida belgilandi: <b>"+esc(item.title)+"</b>\n🔢 #"+esc(item.series_code||item.code)+partInfo+"\n\n📥 Tanlangan videolar: "+items.length+"\nYana Server postini forward qiling yoki saqlashni bosing.",{reply_markup:manualImportKb(items.length)});
  }
  if(d.startsWith("newtype:")||d.startsWith("movie_type:")){
   const st=await stateGet(env,u.id);
   if(!st||st.state!=="movie_add_type"||!(await isAdmin(env,u)))return cb(env,q.id,"Avval kino qo‘shishni boshlang",true);
   const x=st.data,p=d.endsWith(":1")?1:0;
   let code=String(x.code||"");
   try{
    if(!code)code=await nextMovieCode(env);
    const ins=await dbRun(env,"INSERT INTO movies(code,title,file_id,link_url,prime_only,views,added_by,created_at) VALUES(?,?,?,?,?,0,?,?)",[code,x.title,x.file_id,x.link_url||null,p,u.id,now()]);
    if(!ins.meta||ins.meta.changes!==1)throw new Error("Kino bazaga saqlanmadi.");
    const movie={id:ins.meta.last_row_id,code,title:x.title,file_id:x.file_id,link_url:x.link_url||null,prime_only:p,storage_chat_id:null,storage_message_id:null};
    let archiveNote="";
    try{
     const archived=await archiveMovieFromMessage(env,movie,x.video_chat_id||id,x.video_message_id,false);
     archiveNote=archived?"\n📦 Video server kanaliga kod va nomi bilan arxivlandi.":"\n⚠️ Server kanali sozlanmagan — kino katalogga saqlandi, lekin arxivlanmadi.";
    }catch(e){archiveNote="\n⚠️ Serverga arxivlashda xato: "+esc(e.message||"Telegram xatosi");}
    await stateSet(env,u.id,null);
    await cb(env,q.id,"Kino saqlandi");
    return send(env,id,"✅ Kino qo‘shildi.\n🎬 "+esc(x.title)+"\n🔢 Avtomatik kod: #"+esc(code)+archiveNote,{reply_markup:movieKb()});
   }catch(e){return cb(env,q.id,"Kino saqlanmadi: "+String(e.message||"xato").slice(0,180),true);}
  }
 if(d.startsWith("movie_delete:")){if(!(await isAdmin(env,u)))return cb(env,q.id,"Admin huquqi kerak",true);const parts=d.split(":"),action=parts[1],mid=Number(parts[2]);if(action==="no"){await stateSet(env,u.id,null);await cb(env,q.id,"Bekor qilindi");return send(env,id,"🗑 Kino o'chirish bekor qilindi.",{reply_markup:movieKb()});}if(action!=="yes"||!Number.isSafeInteger(mid)||mid<=0)return cb(env,q.id,"So'rov xato",true);const st=await stateGet(env,u.id);if(st&&st.state==="delete_confirm"&&Number(st.data.mid)!==mid)return cb(env,q.id,"So'rov eskirgan",true);const mv=await db1(env,"SELECT * FROM movies WHERE id=?",[mid]);if(!mv)return cb(env,q.id,"Kino topilmadi",true);await dbRun(env,"DELETE FROM movies WHERE id=?",[mid]);await stateSet(env,u.id,null);await cb(env,q.id,"Kino o'chirildi");return send(env,id,"✅ Kino o'chirildi: "+esc(mv.title),{reply_markup:movieKb()});}
 if(d.startsWith("delmovie:")){if(!(await isAdmin(env,u)))return cb(env,q.id,"Admin huquqi kerak",true);const st=await stateGet(env,u.id);if(!st||st.state!=="delete_confirm")return cb(env,q.id,"So'rov eskirgan",true);if(d.endsWith(":no")){await stateSet(env,u.id,null);await cb(env,q.id,"Bekor qilindi");return send(env,id,"O'chirish bekor qilindi.",{reply_markup:movieKb()});}const mid=Number(d.split(":")[2]);if(mid!==Number(st.data.mid))return cb(env,q.id,"ID mos emas",true);await dbRun(env,"DELETE FROM movies WHERE id=?",[mid]);await stateSet(env,u.id,null);await cb(env,q.id,"O'chirildi");return send(env,id,"✅ Kino o'chirildi.",{reply_markup:movieKb()});}
 if(d.startsWith("movie_edit:")){if(!(await isAdmin(env,u)))return cb(env,q.id,"Admin huquqi kerak",true);const st=await stateGet(env,u.id);if(st&&st.state&&st.state.startsWith("edit_"))return cb(env,q.id,"Joriy tahrirlash jarayonini tugating",true);await stateSet(env,u.id,"edit_lookup",{});await cb(env,q.id,"Eski tahrirlash sessiyasi yangilandi");return send(env,id,"✏️ Eski tahrirlash sessiyasi Render xotirasidan ko'chmagan. Davom etish uchun 1–5 xonali kino kodini qayta yuboring.",{reply_markup:backKb()});}
 if(d.startsWith("editmenu:")){const st=await stateGet(env,u.id);if(!(await isAdmin(env,u)))return cb(env,q.id,"Admin huquqi kerak",true);if(!st||!["edit_menu","edit_link","edit_type"].includes(st.state))return cb(env,q.id,"Tahrirlash so'rovi eskirgan",true);const action=d.slice(9),mid=st.data.mid;if(action==="back"){if(st.state!=="edit_menu")return cb(env,q.id,"Joriy amalni tugating yoki bekor qiling",true);await stateSet(env,u.id,null);await cb(env,q.id,"");return send(env,id,"🎬 Kino boshqaruvi",{reply_markup:movieKb()});}if(action==="video"&&st.state==="edit_menu"){await stateSet(env,u.id,"edit_video",{mid});await cb(env,q.id,"");return send(env,id,"🎬 Yangi videoni VIDEO ko'rinishida yuboring.",{reply_markup:backKb()});}if(action==="link"&&st.state==="edit_menu"){await stateSet(env,u.id,"edit_link",{mid});await cb(env,q.id,"");return send(env,id,"🔗 Yangi Telegram linkini yuboring. Linkni olib tashlash yoki menyuga qaytish mumkin.",{reply_markup:{inline_keyboard:[[{text:"🗑 Linkni olib tashlash",callback_data:"editmenu:link_remove",style:"danger"}],[{text:"⬅️ Tahrirlash menyusi",callback_data:"editmenu:return_menu",style:"primary"}]]}});}if(action==="type"&&st.state==="edit_menu"){await stateSet(env,u.id,"edit_type",{mid});await cb(env,q.id,"");return send(env,id,"⭐ Kino turini tanlang:",{reply_markup:{inline_keyboard:[[{text:"🆓 Oddiy",callback_data:"editmenu:type:0",style:"success"},{text:"⭐ Faqat Prime",callback_data:"editmenu:type:1",style:"success"}],[{text:"⬅️ Tahrirlash menyusi",callback_data:"editmenu:return_menu",style:"primary"}]]}});}if(action==="return_menu"&&(st.state==="edit_link"||st.state==="edit_type")){await stateSet(env,u.id,"edit_menu",{mid});await cb(env,q.id,"");return send(env,id,"✏️ Qaysi qismini o'zgartirasiz?",{reply_markup:movieEditKb()});}if(action==="link_remove"&&st.state==="edit_link"){await dbRun(env,"UPDATE movies SET link_url=NULL WHERE id=?",[mid]);await stateSet(env,u.id,"edit_menu",{mid});await cb(env,q.id,"Link olib tashlandi");return send(env,id,"✅ Link olib tashlandi.",{reply_markup:movieEditKb()});}if(action==="type:0"||action==="type:1"){if(st.state!=="edit_type")return cb(env,q.id,"Avval kino turi menyusini oching",true);await dbRun(env,"UPDATE movies SET prime_only=? WHERE id=?",[action.endsWith(":1")?1:0,mid]);await stateSet(env,u.id,"edit_menu",{mid});await cb(env,q.id,"Kino turi yangilandi");return send(env,id,"✅ Kino turi o'zgartirildi.",{reply_markup:movieEditKb()});}if(action==="title"||action==="code"){if(st.state!=="edit_menu")return cb(env,q.id,"Avval tahrirlash menyusiga qayting",true);await stateSet(env,u.id,action==="title"?"edit_title":"edit_code",{mid});await cb(env,q.id,"");return send(env,id,action==="title"?"📝 Yangi kino nomini yuboring.":"✏️ Yangi 1–5 xonali kodni yuboring.",{reply_markup:backKb()});}return cb(env,q.id,"Noma'lum amal",true);}
 if(d==="prime_paid"){
  const st=await stateGet(env,u.id);
  if(!st||st.state!=="payment")return cb(env,q.id,"Avval tarifni tanlang.",true);
  await stateSet(env,u.id,"payment_receipt",st.data);
  await cb(env,q.id,"Chek yuborish oynasi ochildi");
  return send(env,id,"📸 <b>TO‘LOV CHEKINI YUBORING</b>\n\nBank ilovasidan olingan asl chekni rasm ko‘rinishida yuboring.\n\n⚠️ <b>Soxta, montaj qilingan yoki boshqa to‘lovga tegishli chek yubormang.</b> Fake chek admin tomonidan tasdiqlansa, birinchi safar ogohlantirish beriladi. Ikkinchi safar botdan bloklanasiz.",{reply_markup:backKb()});
 }
 if(d==="prime_cancel"){
  await stateSet(env,u.id,null);await cb(env,q.id,"Bekor qilindi");
  return send(env,id,"⭐ Prime tariflari bekor qilindi. Kerak bo‘lsa, Prime status bo‘limidan qayta tanlang.",{reply_markup:mainKb()});
 }
 if(d.startsWith("prime:")){
  const locked=Number((await db1(env,"SELECT (SELECT COUNT(*) FROM movies WHERE prime_only=1)+(SELECT COUNT(*) FROM series WHERE prime_only=1) n")).n)||0;
  if(!locked)return cb(env,q.id,"Hozir Prime katalogida yopiq kontent yo‘q. Hozircha to‘lov qilmang.",true);
  const p=await db1(env,"SELECT * FROM prime_prices WHERE plan_key=?",[d.split(":")[1]]);
  if(!p)return cb(env,q.id,"Tarif topilmadi",true);
  const aid=(await refAdmin(env,u.id))||(await superId(env));if(!aid)return cb(env,q.id,"Mas'ul admin yo‘q",true);
  const card=await db1(env,"SELECT * FROM cards WHERE admin_id=?",[aid]);if(!card)return cb(env,q.id,"Admin kartasi sozlanmagan",true);
  await stateSet(env,u.id,"payment",{admin:aid,plan:p.plan_name,days:p.days,price:p.price});
  await cb(env,q.id,"");
  return send(env,id,"⭐ <b>PRIME OBUNA · "+esc(p.plan_name)+"</b>\n\n💎 <b>To‘lov: "+formatMoney(p.price)+" so‘m</b>\n\n💳 <b>Uzcard / Humo</b>\n<code>"+esc(card.card_number)+"</code>\n👤 Karta egasi: <b>"+esc(card.card_owner)+"</b>\n\n1. Yuqoridagi kartaga to‘lov qiling.\n2. To‘lovdan keyin <b>To‘ladim</b> tugmasini bosing.\n3. Keyingi xabarda asl chekni yuboring.",{reply_markup:{inline_keyboard:[[{text:"✅ To‘ladim",callback_data:"prime_paid",style:"success"}],[{text:"⬅️ Orqaga",callback_data:"prime_cancel",style:"primary"}]]}});
 }
 if(d.startsWith("pay:")){
  const bits=d.split(":"),pid=Number(bits[2]),payAction=bits[1],p=await db1(env,"SELECT * FROM payments WHERE id=?",[pid]);
  if(!p)return cb(env,q.id,"To‘lov topilmadi",true);
  if(p.admin_id!==u.id&&!s)return cb(env,q.id,"Ruxsat yo‘q",true);
  if(payAction==="fake"){
   if(p.status!=="pending")return cb(env,q.id,"To‘lov allaqachon ko‘rilgan",true);
   await cb(env,q.id,"Fake deb belgilashni tasdiqlang",true);
   return send(env,id,"🚫 <b>FAKE CHEK DEB BELGILAYSIZMI?</b>\n\nFaqat bank cheki soxta yoki tahrirlanganligi tekshirilgan bo‘lsa tasdiqlang. Ikkinchi tasdiqlangan holatda foydalanuvchi bloklanadi va oxirgi 48 soatdagi kuzatilgan chat xabarlari o‘chiriladi.",{reply_markup:{inline_keyboard:[[{text:"🚫 Ha, fake",callback_data:"pay:fake_confirm:"+pid,style:"danger"},{text:"⬅️ Bekor qilish",callback_data:"pay:fake_cancel:"+pid,style:"primary"}]]}});
  }
  if(payAction==="fake_cancel")return cb(env,q.id,"Bekor qilindi");
  if(payAction==="fake_confirm"){
   if(p.status!=="pending")return cb(env,q.id,"To‘lov allaqachon ko‘rilgan",true);
   const upd=await dbRun(env,"UPDATE payments SET status='fake',decided_at=? WHERE id=? AND status='pending'",[now(),pid]);
   if(!upd.meta||upd.meta.changes!==1)return cb(env,q.id,"To‘lov allaqachon ko‘rilgan",true);
   const strike=await db1(env,"INSERT INTO fake_receipt_strikes(user_id,strike_count,updated_at) VALUES(?,1,?) ON CONFLICT(user_id) DO UPDATE SET strike_count=fake_receipt_strikes.strike_count+1,updated_at=excluded.updated_at RETURNING strike_count",[p.user_id,now()]);
   const count=Number(strike&&strike.strike_count||1);
   if(count<2){
    await cb(env,q.id,"Fake chek qayd etildi · 1/2",true);
    try{await send(env,p.user_id,"⚠️ <b>FAKE CHEK BO‘YICHA OGOHLANTIRISH</b>\n\nAdmin yuborgan chekingizni soxta yoki tahrirlangan deb tasdiqladi. Bu birinchi ogohlantirish. Takrorlansa, botdan bloklanasiz.");}catch(_){}
    return send(env,id,"⚠️ Fake chek qayd etildi. Foydalanuvchiga birinchi ogohlantirish yuborildi. Keyingi tasdiqlangan holat bloklashga olib keladi.");
   }
   await dbRun(env,"INSERT INTO receipt_bans(user_id,reason,created_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET reason=excluded.reason,created_at=excluded.created_at",[p.user_id,"2 ta admin tasdiqlagan fake Prime chek",now()]);
   await cb(env,q.id,"2/2 · Foydalanuvchi bloklandi",true);
   const cleanup=await deleteReceiptHistory(env,p.user_id);
   return send(env,id,"🚫 <b>FOYDALANUVCHI BLOKLANDI</b>\n\n🆔 User: <code>"+p.user_id+"</code>\n⚠️ Tasdiqlangan fake cheklar: 2/2\n🧹 Xabarlarni o‘chirish: "+cleanup.deleted+"/"+cleanup.attempted+" ta muvaffaqiyatli. Telegram cheklovi yoki 48 soatlik muddat sabab ayrimlari qolishi mumkin.");
  }
  if(p.status!=="pending")return cb(env,q.id,"Allaqachon ko‘rilgan",true);
  if(payAction==="ok"){
   const usr=await db1(env,"SELECT prime_until FROM users WHERE user_id=?",[p.user_id]);let until;
   if(!p.days)until="9999-12-31 23:59:59";
   else{let dt=new Date();if(usr&&usr.prime_until){const old=new Date(String(usr.prime_until).replace(" ","T")+"Z");if(old>dt)dt=old;}dt.setUTCDate(dt.getUTCDate()+p.days);until=dt.toISOString().slice(0,19).replace("T"," ");}
   const up=await dbRun(env,"UPDATE payments SET status='approved',decided_at=? WHERE id=? AND status='pending'",[now(),pid]);
   if(!up.meta||up.meta.changes!==1)return cb(env,q.id,"Allaqachon ko‘rilgan",true);
   await dbRun(env,"UPDATE users SET prime_until=? WHERE user_id=?",[until,p.user_id]);
   await cb(env,q.id,"Tasdiqlandi");
   try{await send(env,p.user_id,"✅ <b>TO‘LOV TASDIQLANDI</b>\n⭐ Prime: "+esc(p.plan)+"\n📅 Tugash muddati: "+until);}catch(_){}
   return;
  }
  if(payAction==="no"){
   await dbRun(env,"UPDATE payments SET status='rejected',decided_at=? WHERE id=? AND status='pending'",[now(),pid]);
   await cb(env,q.id,"Rad etildi");
   try{await send(env,p.user_id,"❌ Prime to‘lovi rad etildi. Agar chek asl bo‘lsa, admin bilan bog‘laning.");}catch(_){}
   return;
  }
 }
 
if(d==="balance:withdraw"){if(!(await isAdmin(env,u)))return cb(env,q.id,"Admin huquqi kerak",true);const b=await adminBalanceInfo(env,u.id),min=Math.max(0,((await appSetting(env,"min_withdrawal_uzs"))===null?1000:Number(await appSetting(env,"min_withdrawal_uzs"))||0));if(b.balance<min)return cb(env,q.id,"Yechish uchun balans yetarli emas. Hozir: "+num(b.balance)+" so'm",true);await stateSet(env,u.id,"withdraw_amount",{});await cb(env,q.id,"");return send(env,id,"💸 Qancha pul yechmoqchisiz?\n\nBalans: "+formatMoney(b.balance)+"\nMinimal: "+formatMoney(min),{reply_markup:backKb()});}
if(d==="balance:refresh"){if(!(await isAdmin(env,u)))return cb(env,q.id,"Admin huquqi kerak",true);const b=await adminBalanceInfo(env,u.id);await cb(env,q.id,"Balans yangilandi");return send(env,id,"💰 <b>Referral balans</b>\n\n🚀 /start bosganlar: "+b.total+"\n✅ Kanal obunasi tasdiqlangan: "+b.verified+"\n⏳ Hali tasdiqlanmagan: "+b.pending+"\n💎 Har biri: "+formatMoney(b.reward)+"\n📈 Jami yig'ilgan: "+formatMoney(b.earned)+"\n💳 Yechish mumkin: "+formatMoney(b.balance),{reply_markup:{inline_keyboard:[[{text:"💸 Pul yechish",callback_data:"balance:withdraw",style:"success"}],[{text:"🔄 Yangilash",callback_data:"balance:refresh",style:"primary"}]]}});}
if(d.startsWith("withdraw:")){
 if(!s)return cb(env,q.id,"Pul yechish so'rovini faqat superadmin ko'rib chiqadi",true);
 const parts=d.split(":"),action=parts[1],rid=Number(parts[2]),req=await db1(env,"SELECT * FROM withdraw_requests WHERE id=?",[rid]);
 if(!req)return cb(env,q.id,"So'rov topilmadi",true);
 if(req.status!=="pending")return cb(env,q.id,"Bu so'rov allaqachon ko'rilgan",true);
 if(action==="approve"){
  const batch=await env.DB.batch([
   env.DB.prepare("UPDATE withdraw_requests SET status='approved',decided_at=? WHERE id=? AND status='pending' AND EXISTS(SELECT 1 FROM admin_balances WHERE admin_id=? AND balance>=?)").bind(now(),rid,req.admin_id,req.amount),
   env.DB.prepare("INSERT OR IGNORE INTO balance_transactions(admin_id,user_id,request_id,kind,amount,created_at) SELECT admin_id,NULL,id,'withdrawal',-amount,? FROM withdraw_requests WHERE id=? AND status='approved' AND NOT EXISTS(SELECT 1 FROM balance_transactions WHERE request_id=? AND kind='withdrawal')").bind(now(),rid,rid)
  ]);
  if(!batch[0].meta||batch[0].meta.changes!==1||!batch[1].meta||batch[1].meta.changes!==1)return cb(env,q.id,"Balans yetarli emas yoki so'rov eskirgan",true);
  await cb(env,q.id,"Yechish tasdiqlandi");
  try{await send(env,req.admin_id,"✅ Pul yechish so'rovingiz tasdiqlandi.\n💰 Summa: "+formatMoney(req.amount)+"\n💳 Karta: "+esc(req.card_number||""));}catch(_){}
  return send(env,id,"✅ Pul yechish tasdiqlandi.\n🧾 So'rov: #"+rid);
 }
 if(action==="reject"){
  await dbRun(env,"UPDATE withdraw_requests SET status='rejected',decided_at=? WHERE id=? AND status='pending'",[now(),rid]);
  await cb(env,q.id,"Rad etildi");
  try{await send(env,req.admin_id,"❌ Pul yechish so'rovingiz rad etildi.\n💰 Summa: "+formatMoney(req.amount));}catch(_){}
  return send(env,id,"❌ So'rov rad etildi. Balansdan pul ayrilmadi.");
 }
 return cb(env,q.id,"Noma'lum amal",true);
}
if(d.startsWith("orderpay:")){
 const parts=d.split(":"),action=parts[1],oid=Number(parts[2]),ord=await db1(env,"SELECT * FROM orders WHERE id=?",[oid]);
 if(!ord)return cb(env,q.id,"Buyurtma topilmadi",true);
 if(ord.admin_id!==u.id&&!s)return cb(env,q.id,"Bu buyurtma sizga biriktirilmagan",true);
 if(ord.status!=="pending_review")return cb(env,q.id,"Buyurtma allaqachon ko'rilgan",true);
 if(action==="approve"){
  const upd=await dbRun(env,"UPDATE orders SET status='approved',decided_at=? WHERE id=? AND status='pending_review'",[now(),oid]);
  if(!upd.meta||upd.meta.changes!==1)return cb(env,q.id,"Buyurtma allaqachon ko'rilgan",true);
  await cb(env,q.id,"To'lov tasdiqlandi");
  try{await send(env,ord.user_id,"✅ Kino buyurtmangiz to'lovi tasdiqlandi!\n🧾 Buyurtma: #"+oid+"\n💰 "+formatMoney(ord.price));}catch(_){}
  try{await send(env,ord.admin_id,"✅ To'langan buyurtma tasdiqlandi.\n🧾 #"+oid+"\n👤 User: "+ord.user_id+"\n📝 "+esc(ord.text));}catch(_){}
  return;
 }
 if(action==="reject"){
  await dbRun(env,"UPDATE orders SET status='rejected',decided_at=? WHERE id=? AND status='pending_review'",[now(),oid]);
  await cb(env,q.id,"To'lov rad etildi");
  try{await send(env,ord.user_id,"❌ Kino buyurtmangiz to'lovi rad etildi. Admin bilan bog'laning.\n🧾 Buyurtma: #"+oid);}catch(_){}
  return;
 }
 return cb(env,q.id,"Noma'lum amal",true);
}
if(d==="price:noop"){if(!s)return cb(env,q.id,"Ruxsat yo'q",true);const mode=(await appSetting(env,"movie_order_mode"))||"free";return cb(env,q.id,"Kino buyurtma rejimi: "+(mode==="paid"?"PULLI":"BEPUL"),true);}
 if(d==="price:order_mode:free"||d==="price:order_mode:paid"){
 if(!s)return cb(env,q.id,"Faqat superadmin",true);
 const mode=d.endsWith(":paid")?"paid":"free";if(mode==="paid"&&Number(await appSetting(env,"movie_order_price"))<=0)return cb(env,q.id,"Avval pulli buyurtma narxini belgilang",true);
 await setAppSetting(env,"movie_order_mode",mode);
 await cb(env,q.id,"Kino buyurtmasi "+(mode==="paid"?"pulli":"bepul")+" qilindi");
 const p=await prices(env),price=Number(await appSetting(env,"movie_order_price"))||0,rewardSetting=await appSetting(env,"referral_reward_uzs"),reward=rewardSetting===null?100:Math.max(0,Number(rewardSetting)||0);
 return send(env,id,await pricingText(env),{reply_markup:pricingSettingsKb(p,mode,price,reward,((await appSetting(env,"min_withdrawal_uzs"))===null?1000:Number(await appSetting(env,"min_withdrawal_uzs"))||0))});
}
if(d==="price:order_amount"||d==="price:referral_reward"||d==="price:min_withdrawal"){
 if(!s)return cb(env,q.id,"Faqat superadmin",true);
 const key=d==="price:order_amount"?"movie_order_price":d==="price:referral_reward"?"referral_reward_uzs":"min_withdrawal_uzs";
 const current=Number(await appSetting(env,key))||0;
 await stateSet(env,u.id,"config_price",{key});
 await cb(env,q.id,"");
 const label=key==="movie_order_price"?"Kino buyurtma narxi":key==="referral_reward_uzs"?"Har bir tasdiqlangan referral mukofoti":"Minimal pul yechish summasi";
 return send(env,id,"💵 "+label+"\nHozirgi qiymat: "+formatMoney(current)+"\n\nYangi qiymatni so'mda yuboring.",{reply_markup:backKb()});
}

 if(d==="import:guide"){if(!s)return cb(env,q.id,"Faqat superadmin",true);await cb(env,q.id,"");return send(env,id,"🔐 <b>Telegram akkauntini xavfsiz ulash</b>\n\n1. Importer ZIP faylini ChatGPT suhbatidan yuklab oling.\n2. Python 3 va requirements.txt ni o'rnating.\n3. my.telegram.org dan API_ID va API_HASH oling.\n4. Login kodi va 2FA faqat o'z terminalingizga kiritiladi.\n5. .session fayli akkauntingizga to'liq kirish huquqini beradi — uni hech kimga yubormang.\n\nImporterni avval DRY-RUN qiling, keyin 10 ta test, so'ng to'liq import.",{reply_markup:backKb()});}
if(d==="import:enable"){
 if(!s)return cb(env,q.id,"Faqat superadmin",true);
 const server=await appSetting(env,"server_channel_id");
 if(!server)return cb(env,q.id,"Avval server kanalini sozlang",true);
 const me=await api(env,"getMe",{});
 const member=await api(env,"getChatMember",{chat_id:server,user_id:me.id});
 if(member.status!=="administrator"&&member.status!=="creator")return cb(env,q.id,"Bot server kanalda admin emas",true);
 const webhook="https://kinocinema-bot.omonovorg.workers.dev/telegram/webhook";
 await api(env,"setWebhook",{url:webhook,secret_token:env.WEBHOOK_SECRET,allowed_updates:["message","callback_query","channel_post","edited_channel_post"],drop_pending_updates:false});
 const info=await api(env,"getWebhookInfo",{});
 await setAppSetting(env,"channel_post_webhook_enabled","1");
 await dbRun(env,"INSERT INTO app_settings(key,value) VALUES('webhook_info',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify(info)]);
 await cb(env,q.id,"Import postlari yoqildi");
 return send(env,id,"✅ Server kanalidagi yangi va tahrirlangan postlar qabul qilinadi.\n\nEndi Telegram akkauntini importer dasturida, faqat o'z qurilmangizda ulang.",{reply_markup:adminKb(true)});
}
if(d.startsWith("seriespage:")){
 const parts=d.split(":");
 const sid=Number(parts[1]),page=Number(parts[2]);
 const serial=await db1(env,"SELECT * FROM series WHERE id=?",[sid]);
 if(!serial)return cb(env,q.id,"Serial topilmadi",true);
 if(serial.prime_only&&!(await canUsePrime(env,u))){await cb(env,q.id,"");return sendPrimeOffer(env,id,u,"🔒 Bu serial Prime kontent.");}
 await cb(env,q.id,"");
 return showSeries(env,id,serial,page,q.message);
}
if(d.startsWith("series_select:")){
 const sid=Number(d.split(":")[1]),serial=await db1(env,"SELECT * FROM series WHERE id=?",[sid]);
 if(!serial)return cb(env,q.id,"Serial topilmadi",true);
 if(serial.prime_only&&!(await canUsePrime(env,u))){await cb(env,q.id,"");return sendPrimeOffer(env,id,u,"🔒 Bu serial Prime kontent.");}
 const first=await db1(env,"SELECT e.*,s.code AS series_code,s.title AS series_title,s.prime_only FROM series_episodes e JOIN series s ON s.id=e.series_id WHERE e.series_id=? AND e.episode_no=1 AND (e.file_id IS NOT NULL OR e.link_url IS NOT NULL)",[sid]);
 await cb(env,q.id,"");
 if(first){await dbRun(env,"UPDATE series_episodes SET views=views+1 WHERE id=?",[first.id]);return deliverEpisode(env,id,first);}
 return showSeries(env,id,serial,0,null);
}
if(d.startsWith("episode:")){
 const eid=Number(d.split(":")[1]),ep=await db1(env,"SELECT e.*,s.code AS series_code,s.title AS series_title,s.prime_only FROM series_episodes e JOIN series s ON s.id=e.series_id WHERE e.id=?",[eid]);
 if(!ep)return cb(env,q.id,"Serial qismi topilmadi",true);
 if(ep.prime_only&&!(await canUsePrime(env,u))){await cb(env,q.id,"");return sendPrimeOffer(env,id,u,"🔒 Bu qism Prime kontent.");}
 await dbRun(env,"UPDATE series_episodes SET views=views+1 WHERE id=?",[eid]);
 await cb(env,q.id,"");return deliverEpisode(env,id,ep);
}

 if(d.startsWith("broadcast_target:")){if(!s)return cb(env,q.id,"Ruxsat yo'q",true);const target=d.slice("broadcast_target:".length);if(!["all","prime","regular"].includes(target))return cb(env,q.id,"Segment xato",true);await stateSet(env,u.id,"broadcast_content",{target});await cb(env,q.id,"");return send(env,id,"📝 Endi xabarni yuboring.\n\n🖼 RASM + MATN yoki faqat MATN yuborishingiz mumkin.",{reply_markup:backKb()});}
 if(d==="broadcast:cancel"){if(!s)return cb(env,q.id,"Ruxsat yo'q",true);const st=await stateGet(env,u.id);if(!st||st.state!=="broadcast_confirm")return cb(env,q.id,"Broadcast topilmadi",true);await stateSet(env,u.id,null);await cb(env,q.id,"Bekor qilindi");return showAdmin(env,id,true);}
 if(d==="broadcast:send"){if(!s)return cb(env,q.id,"Ruxsat yo'q",true);const st=await stateGet(env,u.id);if(!st||st.state!=="broadcast_confirm")return cb(env,q.id,"Xabar topilmadi yoki eskirgan",true);const data=st.data||{};if(!data.source_chat_id||!data.source_message_id)return cb(env,q.id,"Xabar manbasi yo'q",true);const users=data.target==="prime"?await dbAll(env,"SELECT user_id FROM users WHERE prime_until IS NOT NULL AND prime_until>? ORDER BY user_id",[now()]):data.target==="regular"?await dbAll(env,"SELECT user_id FROM users WHERE prime_until IS NULL OR prime_until<=? ORDER BY user_id",[now()]):await dbAll(env,"SELECT user_id FROM users ORDER BY user_id");let sent=0,failed=0;await cb(env,q.id,"Broadcast boshlandi");for(let i=0;i<users.length;i++){try{await api(env,"copyMessage",{chat_id:users[i].user_id,from_chat_id:data.source_chat_id,message_id:data.source_message_id});sent++;}catch(e){failed++;if(/bot was blocked|user is deactivated|chat not found|forbidden/i.test(String(e.message||e))){try{await dbRun(env,"UPDATE users SET blocked_at=? WHERE user_id=?",[now(),users[i].user_id]);}catch(_){}}}if((i+1)%25===0)await new Promise(r=>setTimeout(r,1000));else await new Promise(r=>setTimeout(r,40));}await stateSet(env,u.id,null);return send(env,id,"✅ Broadcast tugadi.\n\n👥 Jami: "+users.length+"\n📨 Yetkazildi: "+sent+"\n❌ Yetkazilmadi: "+failed,{reply_markup:adminKb(true)});}
 if(d==="price:reset"){if(!s)return cb(env,q.id,"Ruxsat yo'q",true);const defaults=[["7","7 kun",7000,7],["1oy","1 oy",20000,30],["3oy","3 oy",50000,90],["lifetime","Umrbod",150000,0]];for(const x of defaults)await dbRun(env,"UPDATE prime_prices SET plan_name=?,price=?,days=?,updated_at=? WHERE plan_key=?",[x[1],x[2],x[3],now(),x[0]]);await setAppSetting(env,"movie_order_mode","free");await setAppSetting(env,"movie_order_price","1000");await setAppSetting(env,"referral_reward_uzs","100");await setAppSetting(env,"min_withdrawal_uzs","1000");await cb(env,q.id,"Standart narxlar tiklandi");const p=await prices(env);return send(env,id,await pricingText(env),{reply_markup:pricingSettingsKb(p,"free",1000,100,1000)});}
 if(d==="tech:export"){if(!s)return cb(env,q.id,"Ruxsat yo'q",true);await cb(env,q.id,"CSV eksport tayyorlanmoqda...");for(const [name,sql] of [["users","SELECT * FROM users ORDER BY user_id"],["movies","SELECT * FROM movies ORDER BY id"],["payments","SELECT * FROM payments ORDER BY id"]]){const rows=await dbAll(env,sql);if(rows.length)await sendCsv(env,u.id,"kinocinema_"+name+".csv",rows);}return send(env,u.id,"✅ CSV eksport tugadi.",{reply_markup:adminKb(true)});}
 if(d.startsWith("price:")){if(!s)return cb(env,q.id,"Ruxsat yo'q",true);const key=d.split(":")[1],p=await db1(env,"SELECT * FROM prime_prices WHERE plan_key=?",[key]);if(!p)return cb(env,q.id,"Tarif topilmadi",true);await stateSet(env,u.id,"price",{key:key});await cb(env,q.id,"");return send(env,id,"🏷 "+p.plan_name+" uchun yangi narxni raqam bilan yuboring.",{reply_markup:backKb()});}
 if(d==="editmenu:")return cb(env,q.id,"Tahrirlash hali mavjud emas",true);
 
if(d==="singlemsg:cancel"||d==="singlemsg:send"){
 if(!(await isAdmin(env,u)))return cb(env,q.id,"Admin huquqi kerak",true);
 const st=await stateGet(env,u.id);
 if(!st||st.state!=="single_message_confirm")return cb(env,q.id,"Xabar so'rovi eskirgan",true);
 if(d==="singlemsg:cancel"){await stateSet(env,u.id,null);await cb(env,q.id,"Bekor qilindi");return showAdmin(env,id,s);}
 const data=st.data||{};
 if(!data.target_user_id||!data.source_chat_id||!data.source_message_id)return cb(env,q.id,"Xabar ma'lumotlari to'liq emas",true);
 try{await api(env,"copyMessage",{chat_id:data.target_user_id,from_chat_id:data.source_chat_id,message_id:data.source_message_id});}
 catch(e){await stateSet(env,u.id,null);await cb(env,q.id,"Yuborilmadi",true);return send(env,id,"❌ Xabar yuborilmadi: "+esc(e.message||"Telegram xatosi"),{reply_markup:adminKb(s)});}
 await stateSet(env,u.id,null);await cb(env,q.id,"Bitta foydalanuvchiga yuborildi");return send(env,id,"✅ Xabar faqat bitta foydalanuvchiga yuborildi.\n🆔 <code>"+data.target_user_id+"</code>",{reply_markup:adminKb(s)});
}
if(d==="server:archive_old"){
 if(!s)return cb(env,q.id,"Faqat superadmin bajara oladi",true);
 await cb(env,q.id,"Eski kinolar arxivlanmoqda...");
 try{const result=await archiveOldMovies(env);return send(env,id,"📦 Eski kinolarni arxivlash tugadi.\n\n🎬 Tekshirildi: "+result.total+"\n✅ Serverga yuklandi: "+result.archived+"\n❌ Xato: "+result.failed+"\n⚠️ Videofaylsiz kino: "+result.noVideo,{reply_markup:serverKb()});}
 catch(e){return send(env,id,"❌ Arxivlash bajarilmadi: "+esc(e.message||"xato"),{reply_markup:serverKb()});}
}
if(d==="server:remove"){
 if(!s)return cb(env,q.id,"Faqat superadmin bajara oladi",true);
 await dbRun(env,"DELETE FROM app_settings WHERE key IN ('server_channel_id','server_channel_title','server_channel_username')");
 await cb(env,q.id,"Server kanali uzildi");
 return send(env,id,"✅ Server kanali uzildi. Avval arxivlangan postlar kanalda qoladi; yangi kino yuklash arxivlanmaydi.",{reply_markup:serverKb()});
}

 return cb(env,q.id,"Noma'lum yoki eskirgan tugma",true);
}
async function update(env,u){if(u.message)return handleMsg(env,u.message);if(u.channel_post)return handleChannelPost(env,u.channel_post);if(u.edited_channel_post)return handleChannelPost(env,u.edited_channel_post);if(u.callback_query)return handleCb(env,u.callback_query);}
