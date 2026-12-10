"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),http=require("node:http");
const fs=require("node:fs"),path=require("node:path"),Module=require("node:module");
const output=path.join(__dirname,"output");
fs.mkdirSync(output,{recursive:true});
const cache=fs.mkdtempSync(path.join(output,"render-network-test-"));
process.env.ONGEKI_APP_DIR=cache;
test.after(()=>{assert.ok(fs.realpathSync(cache).startsWith(fs.realpathSync(output)+path.sep));fs.rmSync(cache,{recursive:true,force:true});});
const file=path.join(__dirname,"app-template.js"),loaded=new Module(file,module);
loaded.filename=file;loaded.paths=module.paths;
let source=fs.readFileSync(file,"utf8").replace("const JACKET_DOWNLOAD_BUDGET_MS = 20000;","const JACKET_DOWNLOAD_BUDGET_MS = 250;");
loaded._compile(source.slice(0,source.lastIndexOf("\nmain().catch"))+"\nmodule.exports={downloadJacket,localizeJackets,fetchWithTimeout,fetchWithRetry,CDP,launchEdge,killBrowser,captureChartPreview,captureLevelScoreImage,captureConstantTableImage,browserCredentialLogin,CredentialError};",file);
const app=loaded.exports;
async function stalledServer() {
  let requests=0;
  const server=http.createServer((_req,res)=>{
    requests++;
    res.writeHead(200,{"Content-Type":"image/webp","Content-Length":"4096"});
    res.flushHeaders();res.write("x"); // 响应头成功，正文永远不发完。
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  return {url:"http://127.0.0.1:"+server.address().port+"/stall",requests:()=>requests,
    close:async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
test("图片收到响应头后正文卡住，也必须在下载超时内结束",async()=>{
  const server=await stalledServer();
  let watchdog;
  try {
    const started=Date.now();
    const result=await Promise.race([app.downloadJacket("body-stall",server.url,80),new Promise(resolve=>{watchdog=setTimeout(()=>resolve("deadline-exceeded"),500);})]);
    assert.notEqual(result,"deadline-exceeded","响应正文没有受到下载超时保护");
    assert.equal(result,"");
    assert.ok(Date.now()-started<500);
  } finally {clearTimeout(watchdog);await server.close();}
});
test("API JSON 正文卡住也受整次请求超时保护",async()=>{
  const server=await stalledServer();
  try {await assert.rejects(()=>app.fetchWithTimeout(server.url,{},80,response=>response.json()),/超时/);}
  finally {await server.close();}
});
test("整批曲绘共享硬预算，失败与未开始项直接用占位图，重复查询不再等公网",async()=>{
  const server=await stalledServer();
  const data={best:Array.from({length:18},(_,i)=>({songId:5000+i,title:"预算测试",jacketUrl:server.url})),
    profile:{avatarUrl:server.url,avatarFallbackUrl:"data:image/svg+xml;base64,dGVzdA=="}};
  try {
    const started=Date.now();
    await app.localizeJackets(data);
    assert.ok(Date.now()-started<1000,"整批下载预算失效");
    assert.ok(data.best.every(row=>/^data:image\//.test(row.jacketUrl)),"失败曲绘不能再交给浏览器重试公网");
    assert.equal(data.profile.avatarUrl,data.profile.avatarFallbackUrl);
    const count=server.requests();
    const again={best:[{songId:5000,title:"预算测试",jacketUrl:server.url}]};
    await app.localizeJackets(again);
    assert.equal(server.requests(),count,"刚失败的曲绘不应重试");
    assert.match(again.best[0].jacketUrl,/^data:image\//);
  } finally {await server.close();}
});
test("浏览器无响应的 CDP 命令会超时，关闭连接会结束未完成命令",async()=>{
  const cdp=new app.CDP("ws://127.0.0.1/unused",{commandTimeoutMs:50});
  cdp.ws={send(){},close(){}};
  await assert.rejects(()=>cdp.send("Runtime.evaluate"),/超时/);
  assert.equal(cdp.pending.size,0);
  const pending=cdp.send("Page.captureScreenshot");
  cdp.close();
  await assert.rejects(()=>pending,/关闭/);
  assert.equal(cdp.pending.size,0);
});

function screenshotBrowser(capture) {
  const events=[];
  let scale;
  return {events,
    async send(method,params={}) {
      events.push({method,params,scale});
      if(method==="Emulation.setDeviceMetricsOverride") scale=params.deviceScaleFactor;
      if(method==="Page.captureScreenshot") return capture(params,scale);
      return {};
    },
    async evaluate(expression) {events.push({method:"paint",expression});},
  };
}
const smallScreenshot={data:Buffer.alloc(2048,1).toString("base64")};
test("谱面截图瞬时失败：同倍率重试成功，调整视口后先等待画面刷新",async()=>{
  let captures=0;
  const cdp=screenshotBrowser(()=>{
    if(++captures===1) throw new Error("CDP 错误: Unable to capture screenshot");
    return smallScreenshot;
  });
  assert.equal((await app.captureChartPreview(cdp,1800,1600)).length,2048);
  assert.equal(captures,2);
  assert.equal(cdp.events.filter(e=>e.method==="Emulation.setDeviceMetricsOverride").length,1);
  const paint=cdp.events.findIndex(e=>e.method==="paint");
  assert.ok(paint>0 && paint<cdp.events.findIndex(e=>e.method==="Page.captureScreenshot"));
  assert.ok(cdp.events.filter(e=>e.method==="Page.captureScreenshot").every(e=>e.params.captureBeyondViewport===false));
});
test("谱面截图高倍率连续失败：自动降倍率，保留完整谱面范围",async()=>{
  const cdp=screenshotBrowser((_params,scale)=>{
    if(scale>1) throw new Error("CDP 错误: Unable to capture screenshot");
    return smallScreenshot;
  });
  await app.captureChartPreview(cdp,1800,1600);
  const shots=cdp.events.filter(e=>e.method==="Page.captureScreenshot");
  assert.equal(shots.at(-1).scale,1);
  assert.ok(shots.every(e=>e.params.clip.width===1800 && e.params.clip.height===1600));
});
test("长谱面按总像素限制截图，短谱面仍可使用两倍像素",async()=>{
  for(const [width,height] of [[2800,8400],[1800,1600]]) {
    const cdp=screenshotBrowser(()=>smallScreenshot);
    await app.captureChartPreview(cdp,width,height);
    const scale=cdp.events.find(e=>e.method==="Emulation.setDeviceMetricsOverride").params.deviceScaleFactor;
    assert.ok(width*height*scale*scale<=32000001);
    if(height===1600) assert.equal(scale,2);
  }
});
test("截图文件过大时仍先降质量，再降倍率",async()=>{
  const large={data:Buffer.alloc(5*1024*1024,1).toString("base64")};
  const cdp=screenshotBrowser((_params,scale)=>scale===2 ? large : smallScreenshot);
  const buffer=await app.captureChartPreview(cdp,1800,1600);
  assert.equal(buffer.length,2048);
  const shots=cdp.events.filter(e=>e.method==="Page.captureScreenshot");
  assert.deepEqual(shots.slice(0,3).map(e=>e.params.quality),[92,85,78]);
  assert.ok(shots.at(-1).scale<2);
});
test("截图持续失败会有界结束，最低尝试 0.75 倍并报告尺寸",async()=>{
  const cdp=screenshotBrowser(()=>{throw new Error("CDP 错误: Unable to capture screenshot");});
  await assert.rejects(()=>app.captureChartPreview(cdp,4000,9000),/重试并降至 3000×6750 后仍失败.*Unable to capture screenshot/);
  assert.equal(cdp.events.filter(e=>e.method==="Page.captureScreenshot").length,4);
});
test("浏览器连接断开不应当成截图容量问题反复重试",async()=>{
  const cdp=screenshotBrowser(()=>{throw new Error("浏览器连接已关闭");});
  await assert.rejects(()=>app.captureChartPreview(cdp,1800,1600),/浏览器连接已关闭/);
  assert.equal(cdp.events.filter(e=>e.method==="Page.captureScreenshot").length,1);
});
test("等级长图仍按 2 倍、质量 95 截图；2 倍连续失败时同倍率重试一次，再逐级降到 1 倍",async()=>{
  const ok=screenshotBrowser(()=>smallScreenshot);
  await app.captureLevelScoreImage(ok,1440,2981);
  assert.deepEqual(ok.events.filter(e=>e.method==="Page.captureScreenshot").map(e=>[e.scale,e.params.quality]),[[2,95]]);
  const cdp=screenshotBrowser((_params,scale)=>{
    if(scale>1) throw new Error("CDP 错误: Unable to capture screenshot");
    return smallScreenshot;
  });
  await app.captureLevelScoreImage(cdp,1440,2981);
  const shots=cdp.events.filter(e=>e.method==="Page.captureScreenshot");
  assert.equal(shots.filter(e=>e.scale===2).length,2);
  assert.equal(shots.at(-1).scale,1);
  assert.ok(shots.every(e=>e.params.clip.width===1440 && e.params.clip.height===2981));
});
test("定数表按 1 倍、质量 90 截图；失败时同倍率重试一次，再降到 0.75 倍，不裁切",async()=>{
  const cdp=screenshotBrowser((_params,scale)=>{
    if(scale>=1) throw new Error("CDP 错误: Unable to capture screenshot");
    return smallScreenshot;
  });
  await app.captureConstantTableImage(cdp,1440,11712);
  const shots=cdp.events.filter(e=>e.method==="Page.captureScreenshot");
  assert.deepEqual(shots.map(e=>[e.scale,e.params.quality]),[[1,90],[1,90],[0.75,90]]);
  assert.ok(shots.every(e=>e.params.clip.width===1440 && e.params.clip.height===11712));
});
test("定数表的曲绘由本地缓存接管：命中的用本地文件，缺的换占位图，不留公网地址给浏览器",async()=>{
  const server=await stalledServer();
  const jackets=path.join(cache,"jacket-cache");
  fs.mkdirSync(jackets,{recursive:true});
  fs.writeFileSync(path.join(jackets,"6001.webp"),Buffer.alloc(2048,1));
  const data={query:"12",total:2,canvas:{width:1440,height:714},groups:[{constant:"12.9",charts:[
    {songId:6001,difficultyId:3,title:"缓存命中",jacketUrl:server.url},
    {songId:6002,difficultyId:3,title:"缓存缺失",jacketUrl:server.url},
  ]}]};
  try {
    await app.localizeJackets(data);
    const [hit,miss]=data.groups[0].charts;
    assert.match(hit.jacketUrl,/^file:.*6001\.webp$/);
    assert.match(miss.jacketUrl,/^data:image\//);
  } finally {await server.close();}
});

test("fetchWithTimeout 透出底层网络错误原因，fetchWithRetry 对瞬时网络故障自动重试成功",async()=>{
  // 1) 未监听端口：暴露 ECONNREFUSED，不再只剩笼统的 fetch failed
  const probe=http.createServer();
  await new Promise(resolve=>probe.listen(0,"127.0.0.1",resolve));
  const deadPort=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  await assert.rejects(
    ()=>app.fetchWithTimeout(`http://127.0.0.1:${deadPort}/test`,{},2000),
    /ECONNREFUSED|网络失败/
  );

  // 2) 首次连接中途断开（ECONNRESET），第二次正常返回 200
  let attempts=0;
  const flaky=http.createServer((req,res)=>{
    attempts++;
    if(attempts===1){req.socket.destroy();return;}
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({ok:true,attempts}));
  });
  await new Promise(resolve=>flaky.listen(0,"127.0.0.1",resolve));
  try {
    const data=await app.fetchWithRetry(
      `http://127.0.0.1:${flaky.address().port}/flaky`,
      {},
      {timeoutMs:2000,retries:2,retryDelayMs:30,label:"测试重试"},
      r=>r.json()
    );
    assert.deepEqual(data,{ok:true,attempts:2});
  } finally {
    flaky.closeAllConnections();
    await new Promise(resolve=>flaky.close(resolve));
  }
});

test("CDP 支持事件订阅与单行超时提示，并能用 Fetch.enable 拦截 302 OAuth 回调而不触达目标站点",async()=>{
  // 1) 单行超时描述，避免多行脚本被日志截断成 (() => {
  const fakeCdp=new app.CDP("ws://127.0.0.1/unused");
  fakeCdp.evaluate=async()=>null;
  await assert.rejects(
    ()=>fakeCdp.waitFor("(() => {\n  return false;\n})()",40,15,"加载测试表单"),
    /等待超时: 加载测试表单/
  );
  await assert.rejects(
    ()=>fakeCdp.waitFor("(() => {\n  return false;\n})()",40,15),
    (err)=>{assert.ok(!err.message.includes("\n"),"超时信息不能换行");return /return false/.test(err.message);}
  );

  // 2) 真实无头浏览器验证：本地 302 跳往 u.otogame.net/auth/callback 时被 CDP 拦截并本地返回 200
  const redirector=http.createServer((_req,res)=>{
    res.writeHead(302,{Location:"https://u.otogame.net/auth/callback?code=UNIT_CODE&state=UNIT_STATE"});
    res.end();
  });
  await new Promise(resolve=>redirector.listen(0,"127.0.0.1",resolve));
  let b=null,cdp=null;
  try {
    b=await app.launchEdge({headless:true});
    cdp=new app.CDP(b.wsUrl);
    await cdp.connect();
    let captured="";
    cdp.on("Fetch.requestPaused",(params)=>{
      captured=params?.request?.url||"";
      cdp.send("Fetch.fulfillRequest",{
        requestId:params.requestId,
        responseCode:200,
        responseHeaders:[{name:"Content-Type",value:"text/html; charset=utf-8"}],
        body:Buffer.from("<!doctype html><title>Captured</title>").toString("base64"),
      }).catch(()=>{});
    });
    await cdp.send("Fetch.enable",{
      patterns:[{urlPattern:"*://*.otogame.net/auth/callback*",requestStage:"Request"}],
    });
    await cdp.navigate(`http://127.0.0.1:${redirector.address().port}/go`);
    const u=new URL(captured);
    assert.equal(u.hostname,"u.otogame.net");
    assert.equal(u.pathname,"/auth/callback");
    assert.equal(u.searchParams.get("code"),"UNIT_CODE");
    assert.equal(u.searchParams.get("state"),"UNIT_STATE");
  } finally {
    if(cdp) cdp.close();
    if(b){
      app.killBrowser(b.proc);
      await new Promise(r=>setTimeout(r,300));
      try{fs.rmSync(b.userDataDir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}catch{}
    }
    redirector.closeAllConnections();
    await new Promise(resolve=>redirector.close(resolve));
  }
});

function createMockBemanicnSpaServer() {
  const spaHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>BEMANICN</title></head><body>
<div id="app"></div>
<script>
const app = document.getElementById("app");
function showToast(msg) {
  const wrap = document.createElement("div");
  wrap.className = "n-notification-container";
  wrap.innerHTML = '<div class="n-notification"><div class="n-notification-main"><pre class="n-notification-main__content"></pre></div></div>';
  wrap.querySelector("pre").textContent = msg;
  document.body.appendChild(wrap);
}
function renderLogin() {
  app.innerHTML = '<form class="form">' +
    '<input class="auth-field" placeholder="邮箱 / 用户名" autocomplete="username">' +
    '<input class="auth-field" type="password" placeholder="密码" autocomplete="current-password">' +
    '<button class="auth-btn" type="submit">登录</button>' +
    '</form>';
  const form = app.querySelector("form");
  const [userInput, passInput] = app.querySelectorAll("input");
  let loginVal = "", passVal = "";
  userInput.addEventListener("input", e => { loginVal = e.target.value; });
  passInput.addEventListener("input", e => { passVal = e.target.value; });
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const q = new URLSearchParams(location.search);
    const reqId = q.get("authRequestID") || "";
    const res = await fetch("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: loginVal, password: passVal, authRequestID: reqId }),
    });
    const data = await res.json();
    if (!res.ok) { showToast(data.message || "登录失败"); return; }
    if (data.mfa_required) {
      app.innerHTML = '<form class="form"><p class="hint">请输入二步验证码</p>' +
        '<input class="auth-field" autocomplete="one-time-code">' +
        '<button class="auth-btn" type="submit">验证</button></form>';
      return;
    }
    if (data.email_verified === false) {
      history.replaceState({}, "", "/verify-email-pending?authRequestID=" + encodeURIComponent(reqId));
      app.innerHTML = "<p>请先验证邮箱</p>";
      return;
    }
    history.replaceState({}, "", "/consent?authRequestID=" + encodeURIComponent(reqId));
    renderConsent(reqId);
  });
}
function renderConsent(reqId) {
  app.innerHTML = "<p>…</p>";
  setTimeout(async () => {
    const res = await fetch("/oauth/consent?authRequestID=" + encodeURIComponent(reqId));
    const data = await res.json();
    if (data.redirect) {
      window.location.href = data.redirect;
      return;
    }
    app.innerHTML = '<div class="box"><p class="lead">是否授权</p><ul class="scopes"><li>profile</li></ul>' +
      '<button class="auth-btn">同意授权</button><button class="ghost">拒绝</button></div>';
    app.querySelector("button.auth-btn").addEventListener("click", async () => {
      const r2 = await fetch("/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auth_request_id: reqId, approve: true }),
      });
      const d2 = await r2.json();
      window.location.href = d2.redirect;
    });
  }, 120);
}
setTimeout(() => {
  if (location.pathname === "/login") renderLogin();
  else if (location.pathname === "/consent") renderConsent(new URLSearchParams(location.search).get("authRequestID") || "");
}, 60);
</script></body></html>`;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/oauth/authorize") {
      const mode = u.searchParams.get("mode") || "auto";
      res.writeHead(302, { Location: `/login?authRequestID=${encodeURIComponent(mode)}` });
      res.end();
      return;
    }
    if (u.pathname === "/login" || u.pathname === "/consent") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(spaHtml);
      return;
    }
    if (u.pathname === "/auth/login" && req.method === "POST") {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        res.writeHead(parsed.password === "wrong" ? 401 : 200, { "Content-Type": "application/json" });
        if (parsed.password === "wrong") {
          res.end(JSON.stringify({ message: "邮箱或密码错误" }));
        } else if (parsed.login === "mfa@example.com") {
          res.end(JSON.stringify({ mfa_required: true }));
        } else if (parsed.login === "unverified@example.com") {
          res.end(JSON.stringify({ email_verified: false }));
        } else {
          res.end(JSON.stringify({ ok: true, email_verified: true }));
        }
      });
      return;
    }
    if (u.pathname === "/oauth/consent" && req.method === "GET") {
      const reqId = u.searchParams.get("authRequestID") || "auto";
      res.writeHead(200, { "Content-Type": "application/json" });
      if (reqId === "auto") {
        res.end(JSON.stringify({ redirect: "https://u.otogame.net/auth/callback?code=AUTO_CODE&state=AUTO_STATE" }));
      } else {
        res.end(JSON.stringify({ client: "otogame", scopes: ["profile", "email"] }));
      }
      return;
    }
    if (u.pathname === "/oauth/consent" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ redirect: "https://u.otogame.net/auth/callback?code=MANUAL_CODE&state=MANUAL_STATE" }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return server;
}

test("新版 accounts.bemanicn.com Vue SPA 登录：覆盖自动授权、首次确认、密码错误、内联 2FA 与未验证邮箱", async () => {
  const server = createMockBemanicnSpaServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const fakeExchange = async (code, state) => ({
    TOKEN: `tok:${code}`,
    REFRESH_TOKEN: `ref:${state}`,
    ID_TOKEN: `id:${code}`,
    name: "TestPlayer",
  });
  try {
    // 1) 已授权账号：/login -> /consent 自动跳回调 -> CDP 拦截直换令牌
    const autoRes = await app.browserCredentialLogin("ok@example.com", "secret", {
      allowVisibleFallback: false,
      stepTimeoutMs: 10000,
      authorizeUrl: `${base}/oauth/authorize?mode=auto`,
      exchangeCallback: fakeExchange,
    });
    assert.equal(autoRes.TOKEN, "tok:AUTO_CODE");
    assert.equal(autoRes.REFRESH_TOKEN, "ref:AUTO_STATE");

    // 2) 首次授权账号：/login -> /consent 异步出现 button.auth-btn -> 点击同意并拦截回调
    const manualRes = await app.browserCredentialLogin("ok@example.com", "secret", {
      allowVisibleFallback: false,
      stepTimeoutMs: 10000,
      authorizeUrl: `${base}/oauth/authorize?mode=manual`,
      exchangeCallback: fakeExchange,
    });
    assert.equal(manualRes.TOKEN, "tok:MANUAL_CODE");
    assert.equal(manualRes.REFRESH_TOKEN, "ref:MANUAL_STATE");

    // 3) 密码错误：捕获 Naive UI toast，抛出 CredentialError（不包装为后台超时）
    await assert.rejects(
      () => app.browserCredentialLogin("ok@example.com", "wrong", {
        allowVisibleFallback: false,
        stepTimeoutMs: 10000,
        authorizeUrl: `${base}/oauth/authorize?mode=auto`,
        exchangeCallback: fakeExchange,
      }),
      err => err instanceof app.CredentialError && /邮箱或密码错误/.test(err.message)
    );

    // 4) 内联二步验证：留在 /login 但出现 input[autocomplete="one-time-code"]
    await assert.rejects(
      () => app.browserCredentialLogin("mfa@example.com", "secret", {
        allowVisibleFallback: false,
        stepTimeoutMs: 10000,
        authorizeUrl: `${base}/oauth/authorize?mode=auto`,
        exchangeCallback: fakeExchange,
      }),
      /二次验证/
    );

    // 5) 未验证邮箱：跳至 /verify-email-pending
    await assert.rejects(
      () => app.browserCredentialLogin("unverified@example.com", "secret", {
        allowVisibleFallback: false,
        stepTimeoutMs: 10000,
        authorizeUrl: `${base}/oauth/authorize?mode=auto`,
        exchangeCallback: fakeExchange,
      }),
      /尚未验证邮箱/
    );
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
