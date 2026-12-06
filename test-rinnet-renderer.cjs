"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");
const { createClient, buildRatingSnapshot, ratingData, normalizeScores, normalizeProfile } = require("./rinnet-client.cjs");

// 渲染核心按 ONGEKI_APP_DIR 定位曲绘缓存目录。测试必须把它指到临时目录，
// 否则用例会把 .miss 标记写进仓库里那份真缓存。
process.env.ONGEKI_APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mia-jacket-cache-"));

// 编译 app-template（注入三份曲库 JSON 与主题包），并把它内部要测的函数导出来。
// 渲染函数换成桩：这里测的是数据映射与曲绘缓存，浏览器里的出图另有实机核对。
function compileApp() {
  const file = path.join(__dirname, "app-template.js");
  let source = fs.readFileSync(file, "utf8");
  for (const [marker, name] of [["SONG_CATALOG", "ongeki-song-catalog.json"], ["INTERNAL_SONG_CATALOG", "ongeki-music-internal.json"], ["SDDT_EXTRAS", "ongeki-sddt-extras.json"]]) {
    source = source.replace('"__' + marker + '_JSON__"', () => JSON.stringify(fs.readFileSync(path.join(__dirname, name), "utf8")));
  }
  const platePath = "completion-search/assets/special-plates.json";
  source = source.replace('"__THEME_BUNDLE_JSON__"', () => JSON.stringify({ [platePath]: fs.readFileSync(path.join(__dirname, "themes", platePath)).toString("base64") }));
  const loaded = new Module(file, module); loaded.filename = file; loaded.paths = module.paths;
  loaded._compile(source.slice(0, source.lastIndexOf("\nmain().catch")) + `
    const captured = {};
    loginWithJobCredentials = getRatingData = async () => { throw new Error("不应登录大饼"); };
    renderLocalTheme = async (json, profile) => { captured.chart = buildLocalThemeData(json, profile); return Buffer.from("test"); };
    renderLocalThemeData = async (data) => { captured.merged = data; return Buffer.from("merged-test"); };
    renderSongDetailTheme = async (song, scores, name) => { captured.song = scores; return Buffer.from("test"); };
    renderCompletionTheme = async data => { captured.plate = data; return Buffer.from("test"); };
    renderLevelScoreTheme = async data => { captured.level = data; return Buffer.from("test"); };
    module.exports = { captured, runJobData, runSongDetailJobData, runCompletionJobData, runLevelScoreJobData, completionVersionSongs, getCompletionPlate,
      collectJacketItems, localizeJackets, findCachedJacket, buildChartInfoThemeData, levelScoreCharts, buildLevelScoreThemeData, buildMergedThemeData };
  `, file);
  return loaded.exports;
}

test("rinnet 快照贯穿分表、单曲、牌子、等级任务，不回退到大饼登录", async () => {
  const app = compileApp();
  const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), "mia-render-data-"));
  try {
    const row = { musicId: 870, level: 3, techScoreMax: 1009000, isAllBreak: true, isFullBell: true, platinumScoreMax: 3220, platinumScoreStar: 4 };
    const act2Row = { musicId: 1192, level: 2, techScoreMax: 1008500, isAllBreak: false, isFullCombo: true, isFullBell: true, platinumScoreMax: 2800, platinumScoreStar: 2 };
    const profile = normalizeProfile({ userName: "RinNET测试玩家", level: 12 });
    const remoteMusic = [{id:870,name:"VIIIbit Explorer",artistName:"Lime",level3:"14,80"}];
    const playerData = { source: "rinnet", profile, rating: ratingData({ old50: [row], new10: [act2Row], pScore: [row] },remoteMusic), song: { found: true, songNo: 870, scores: normalizeScores([row]) } };
    await app.runJobData({ saveDir, playerData });
    assert.equal(app.captured.chart.generatorName, "MiaBot · rinnet");
    assert.match(app.captured.chart.profile.avatarUrl, /^data:image\/svg\+xml;base64,/);
    assert.equal(app.captured.chart.profile.dataSource, "rinnet");
    assert.equal(app.captured.chart.best[0].score, row.techScoreMax);
    assert.equal(app.captured.chart.best[0].constant, 14.6, "本地已收录谱面优先采用本地 14.6 定数");
    assert.equal(app.captured.chart.new[0].constant, 13.6, "Re:Fresh Act.2 新曲保留在 N10");
    assert.equal(app.captured.chart.platinum[0].constant, 14.6);
    assert.equal(app.captured.chart.platinum[0].platinumScoreMax, 3220);
    assert.equal(app.captured.chart.platinum[0].platinumScoreTheory, 3316);
    assert.ok(app.captured.chart.best[0].jacketUrl);
    await app.runSongDetailJobData({ saveDir, playerData, songId: 870, playerName: profile.playerName });
    assert.equal(app.captured.song.scores[0].techScoreMax, row.techScoreMax);
    let exportedSong = 870;
    const client = createClient({ fetchImpl: async url => ({ ok: true, status: 200, json: async () => String(url).includes("user/me")
      ? { cards: [{ luid: "00000000000000000001", extId: 7, default: true }] }
      : String(url).includes("/profile") ? { userName: profile.playerName }
      : { userMusicDetailList: [{ ...row, musicId: exportedSong }] } }) });
    const exported = async () => (await client.snapshot({ cardNumber: "00000000000000000001", aimeId: "7", account: { accessToken: "fake" } }, "level", null, async () => {})).records;
    playerData.records = await exported();
    await app.runLevelScoreJobData({ saveDir, playerData, level: "14.6" });
    assert.equal(app.captured.level.summary.played, 1);
    assert.equal(app.captured.level.charts[0].songId, 870);
    assert.equal(app.captured.level.charts[0].techScore, 1009000);
    const song = app.completionVersionSongs(app.getCompletionPlate("040100"))[0];
    exportedSong = song.id;
    playerData.records = await exported();
    await app.runCompletionJobData({ saveDir, playerData, plateId: "040100" });
    assert.equal(app.captured.plate.summary.master.allBreak, 1);
    assert.equal(app.captured.plate.summary.master.fullBell, 1);
    assert.equal(app.captured.plate.profile.playerName, profile.playerName);
  } finally { fs.rmSync(saveDir, { recursive: true, force: true }); }
});

test("rinnet 头像带官网 Referer 下载并改用本地缓存", async () => {
  const app = compileApp();
  const profile = normalizeProfile({ userName: "头像测试", level: 8, cardId: 100003 });
  const fallback = "data:image/svg+xml;base64,dGVzdA==";
  const data = { profile: { ...profile, avatarFallbackUrl: fallback } };
  const unavailable = normalizeProfile({ userName: "另一个头像", level: 8, cardId: 100004 });
  const missing = { profile: { ...unavailable, avatarFallbackUrl: fallback } };
  const originalFetch = global.fetch;
  const requested = [];
  global.fetch = async (url, options) => {
    assert.equal(options.headers.Referer, "https://portal.naominet.live/");
    requested.push(url);
    return url === profile.avatarUrl
      ? { ok: true, headers: { get: () => "image/webp" }, arrayBuffer: async () => Buffer.alloc(2048, 7) }
      : { ok: false };
  };
  try {
    await app.localizeJackets(data);
    await app.localizeJackets(missing);
  }
  finally { global.fetch = originalFetch; }
  assert.deepEqual(requested, [profile.avatarUrl, unavailable.avatarUrl]);
  assert.match(data.profile.avatarUrl, /^file:\/\//);
  assert.equal(fs.existsSync(new URL(data.profile.avatarUrl)), true);
  assert.equal(missing.profile.avatarUrl, fallback);
});

test("谱面分析：0 级谱面的单曲 Rating 一律写 0，普通谱面照常算", () => {
  // 0 级白谱打多少分都进不了 B50/N10/P50。照定数 0 硬套公式，原来 SSS+ 写 2.050、AAA 写 -1.715。
  const app = compileApp();
  const songs = require("./ongeki-music-internal.json");
  const zero = app.buildChartInfoThemeData(songs.find(song => song.id === 8015), 10);
  assert.deepEqual(zero.scoreRows.map(row => row.rating), ["0.000", "0.000", "0.000", "0.000", "0.000"]);
  assert.ok(zero.platinumRows.every(row => row.rating === "0.000"));
  assert.equal(zero.scoreRows[0].maxBreak, 32.26, "容错照算，只有 Rating 写 0");
  const normal = app.buildChartInfoThemeData(songs.find(song => song.id === 870), 3);
  assert.deepEqual([normal.scoreRows[0].rating, normal.scoreRows[4].rating, normal.platinumRows[0].rating], ["16.650", "12.885", "1.066"]);
});

test("已删的ユーフィリア《Hand in Hand》（id212）不算进進撃牌子，也不进等级表", () => {
  // 导入脚本按曲名借上线状态，曲库里只剩 livetune 那首《Hand in Hand》，id212 就被标成了 online：
  // 進撃一直多算一首打不了的歌，/等级 12 里也列着它。官网现役列表和 arcade-songs（jp:false）都确认它已删除。
  const app = compileApp();
  const plate = app.completionVersionSongs(app.getCompletionPlate("040105"));
  assert.ok(!plate.some(song => song.id === 212));
  for (const level of ["2", "7", "8+", "12"]) assert.ok(!app.levelScoreCharts(level).some(chart => chart.songId === 212), "/等级 " + level);
  assert.ok(app.levelScoreCharts("11+").some(chart => chart.songId === 380), "同名的 livetune 那首照常在");
});

test("等级图顶部统计是包含关系：SSS 含 SSS+，AB、FB 都含 ABFB，白金星是至少 N 星", () => {
  // 作者定的口径：「拿到 AB 的谱面」包括同时 FB 的，跟牌子完成度一样数。
  // 以前 AB、FB 只数单独拿到的，SSS 不含 SSS+，白金星只数正好 N 星的
  const app = compileApp();
  const charts = app.levelScoreCharts("14").slice(0, 6);
  const scores = [
    { tech_score_max: 1010000, is_all_break: true, is_full_bell: true, platinum_score_star: 6 },   // SSS+ · ABFB · 5+ 星
    { tech_score_max: 1008000, is_all_break: true, is_full_bell: false, platinum_score_star: 5 },  // SSS+ · AB · 5 星
    { tech_score_max: 1003000, is_all_break: false, is_full_bell: true, platinum_score_star: 4 },  // SSS · FB · 4 星
    { tech_score_max: 1000000, is_all_break: true, is_full_bell: true, platinum_score_star: 2 },   // SSS · ABFB · 2 星
    { tech_score_max: 990000, is_all_break: false, is_full_bell: false, platinum_score_star: 1 },  // 只有 1 星
    { tech_score_max: 0, is_all_break: true, is_full_bell: true, platinum_score_star: 5 },         // 接口给没玩过的谱面也回一条 0 分记录，不算
  ];
  const records = charts.map((chart, index) => ({
    music: { name: chart.song.name, artist: chart.song.artistName, music_id: chart.songId },
    levelInfo: { difficulty: chart.difficultyId },
    score: { ...scores[index], is_full_combo: scores[index].is_all_break },
  }));
  const { summary } = app.buildLevelScoreThemeData("14", charts, records, { playerName: "测试玩家" }, 1);
  const { total, played, sssPlus, sss, allBreak, fullBell, allBreakFullBell } = summary;
  assert.deepEqual({ total, played, sssPlus, sss, allBreak, fullBell, allBreakFullBell },
    { total: 6, played: 5, sssPlus: 2, sss: 4, allBreak: 3, fullBell: 3, allBreakFullBell: 2 });
  assert.deepEqual([summary.star5, summary.star4, summary.star3, summary.star2, summary.star1], [2, 3, 3, 4, 5],
    "5 星含 5+，4 星含 5 星，1 星就是拿到星的全部谱面");
});

// 曲绘是公网图，国内时通时不通。缓存逻辑决定了这件事的代价：
// 命中就用本地文件（不联网），没命中才去下，下不动的记一笔免得次次白等。
test("曲绘缓存：命中走本地文件，拉不动的记一笔并使用本地占位图", async () => {
  const app = compileApp();
  const cacheDir = path.join(process.env.ONGEKI_APP_DIR, "jacket-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cached = path.join(cacheDir, "870.webp");
  fs.writeFileSync(cached, Buffer.alloc(4096, 7));
  // 127.0.0.1:9（discard 端口）连不上，失败得很快，用例不会挂在网络上
  const dead = "http://127.0.0.1:9/none.png";
  const data = {
    best: [{ song_id: 870, jacketUrl: "https://norca0721.github.io/otoge-db/ongeki/jacket/aaa.png" }],
    new: [{ songId: 999, jacketUrl: dead }],
    profile: { playerName: "缓存测试", avatarUrl: dead },
  };
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    await app.localizeJackets(data);
  } finally { console.log = realLog; }

  assert.equal(data.best[0].jacketUrl, pathToFileURL(cached).href, "命中缓存要换成 file:// 路径");
  assert.match(data.new[0].jacketUrl, /^data:image\//, "失败曲绘直接使用本地占位图");
  assert.match(data.profile.avatarUrl, /^data:image\//, "头像同理");
  assert.ok(fs.existsSync(path.join(cacheDir, "999.miss")), "拉不动的要留标记");
  assert.match(lines.join("\n"), /命中 1 张/);

  // 第二次：刚失败过的不再重试（否则每张图都要白等一轮超时）
  const second = [];
  console.log = (...args) => second.push(args.join(" "));
  try { await app.localizeJackets({ new: [{ songId: 999, jacketUrl: dead }], profile: { avatarUrl: dead } }); }
  finally { console.log = realLog; }
  assert.match(second.join("\n"), /两小时内不再重试/);

  fs.rmSync(process.env.ONGEKI_APP_DIR, { recursive: true, force: true });
});

test("双服合并分表：B50/N10/P50 去重取最好成绩、N10 量纲对齐、上限截断与玩家资料合并", async () => {
  const app = compileApp();
  const otoHash = (n) => String(n).padStart(32, "a");
  // 大饼数据：870 紫定数 14.6（大饼分低），110 紫定数 14.2（大饼分高），N10 1076 紫（大饼 rating=3084 → 完整 15420）
  // 另外再放 55 首大饼曲 + 12 首大饼新曲 + 55 首大饼 P50，用来验证合并后严格截断为 50/10/50。
  const otoBest = [
    {
      music_id: 870, difficulty_id: 3, score: 1000000, rating: 16050,
      is_all_break: false, is_full_combo: false, is_full_bell: false,
      platinum_score_star: 2, platinum_score_max: 2900, platinum_score_theory: 3316,
      music: { music_id: otoHash(870), name: "VIIIbit Explorer", artist: "Lime", level_info: { difficulty: 3, level: 21 } },
    },
    {
      music_id: 110, difficulty_id: 3, score: 1003154, rating: 15910,
      is_all_break: false, is_full_combo: false, is_full_bell: true,
      platinum_score_star: 0, platinum_score_max: 3076, platinum_score_theory: 0,
      music: { music_id: otoHash(110), name: "エンドマークに希望と涙を添えて", artist: "cosMo＠暴走P", level_info: { difficulty: 3, level: 21 } },
    },
    // 曲库外新歌 99999：大饼有 CDN 曲绘哈希，rinnet 分更高但没曲绘，验证胜出时借用大饼曲绘
    {
      music_id: 99999, difficulty_id: 3, score: 1000000, rating: 15650,
      is_all_break: false, is_full_combo: false, is_full_bell: false,
      platinum_score_star: 0, platinum_score_max: 2000, platinum_score_theory: 0,
      music: { music_id: otoHash(99999), name: "双服新歌测试", artist: "Tester", level_info: { difficulty: 3, level: 21 } },
    },
  ];
  for (let i = 0; i < 50; i++) {
    otoBest.push({
      music_id: 20000 + i, difficulty_id: 2, score: 990000, rating: 13350,
      is_all_break: false, is_full_combo: false, is_full_bell: false,
      platinum_score_star: 0, platinum_score_max: 1000, platinum_score_theory: 0,
      music: { music_id: otoHash(20000 + i), name: `OtoFill${i}`, artist: "A", level_info: { difficulty: 2, level: 17 } },
    });
  }
  const otoNew = [
    // 大饼 N10: 1192 红（What's up? Pop!, Re:Fresh Act.2, 定数 13.6）rating=3190（即 15.950 / 5）
    {
      music_id: 1192, difficulty_id: 2, score: 1007500, rating: 3190,
      is_all_break: true, is_full_combo: true, is_full_bell: false,
      platinum_score_star: 0, platinum_score_max: 2416, platinum_score_theory: 0,
      music: { music_id: otoHash(1192), name: "What's up? Pop!", artist: "Capchii", level_info: { difficulty: 2, level: 19 } },
    },
    // 同曲 1196 紫（poppin’ hoppin’ flappin’☆☆☆, Re:Fresh Act.2, 定数 13.5）：大饼 1005000 FB，应与 rinnet 1007500 AB 跨服拼成 1007500 ABFB！
    {
      music_id: 1196, difficulty_id: 3, score: 1005000, rating: 3066,
      is_all_break: false, is_full_combo: false, is_full_bell: true,
      platinum_score_star: 0, platinum_score_max: 2221, platinum_score_theory: 0,
      music: { music_id: otoHash(1196), name: "poppin’ hoppin’ flappin’☆☆☆", artist: "t+pazolite", level_info: { difficulty: 3, level: 19 } },
    },
  ];
  for (let i = 0; i < 8; i++) {
    otoNew.push({
      music_id: 30000 + i, difficulty_id: 2, score: 990000, rating: 2670,
      is_all_break: false, is_full_combo: false, is_full_bell: false,
      platinum_score_star: 0, platinum_score_max: 1000, platinum_score_theory: 0,
      music: { music_id: otoHash(30000 + i), name: `OtoNew${i}`, artist: "A", level_info: { difficulty: 2, level: 17 } },
    });
  }
  const otoPlatinum = [
    // 870 紫在 P50 里大饼 5 星（1065），rinnet 4 星（852）→ 同曲 B50 取 rinnet、P50 取大饼！
    {
      music_id: 870, difficulty_id: 3, score: 1000000, rating: 1065,
      is_all_break: false, is_full_combo: false, is_full_bell: false,
      platinum_score_star: 5, platinum_score_max: 3290, platinum_score_theory: 3316,
      music: { music_id: otoHash(870), name: "VIIIbit Explorer", artist: "Lime", level_info: { difficulty: 3, level: 21 } },
    },
    // 692 红：大饼 2 星（312）
    {
      music_id: 692, difficulty_id: 2, score: 1008320, rating: 312,
      is_all_break: false, is_full_combo: false, is_full_bell: false,
      platinum_score_star: 2, platinum_score_max: 2496, platinum_score_theory: 2602,
      music: { music_id: otoHash(692), name: "Blows Up Everything", artist: "USAO", level_info: { difficulty: 2, level: 17 } },
    },
    // 469 红（Falsum Atlantis.）：模拟旧服务器给 13.3（176），合并时按本地 Act.2 13.1 重算为 171
    {
      music_id: 469, difficulty_id: 2, score: 1008676, rating: 176,
      is_all_break: false, is_full_combo: true, is_full_bell: true,
      platinum_score_star: 1, platinum_score_max: 2725, platinum_score_theory: 2872,
      music: { music_id: otoHash(469), name: "Falsum Atlantis.", artist: "kanone", level_info: { difficulty: 2, level: 19 } },
    },
  ];
  for (let i = 0; i < 50; i++) {
    otoPlatinum.push({
      music_id: 40000 + i, difficulty_id: 2, score: 1008000, rating: 156,
      is_all_break: false, is_full_combo: false, is_full_bell: false,
      platinum_score_star: 1, platinum_score_max: 1800, platinum_score_theory: 2000,
      music: { music_id: otoHash(40000 + i), name: `OtoP${i}`, artist: "A", level_info: { difficulty: 2, level: 17 } },
    });
  }

  const remoteMusic = [
    { id: 870, name: "VIIIbit Explorer", artistName: "Lime", level3: "14,80", noteTotal: [100, 200, 300, 1658, 0] },
    { id: 110, name: "エンドマークに希望と涙を添えて", artistName: "cosMo＠暴走P", level3: "14,20", noteTotal: [100, 200, 300, 1600, 0] },
    { id: 638, name: "足立オウフwwww", artistName: "笑う角を曲がる", level3: "13,80", noteTotal: [274, 554, 840, 1289, 0] },
    { id: 99999, name: "双服新歌测试", artistName: "Tester", level3: "14,20", noteTotal: [100, 200, 300, 1500, 0] },
    { id: 1193, name: "メモリア", artistName: "Aira", level2: "13,50", noteTotal: [100, 200, 1200, 1500, 0] },
    { id: 1196, name: "poppin’ hoppin’ flappin’☆☆☆", artistName: "t+pazolite", level3: "13,50", noteTotal: [100, 200, 300, 1400, 0] },
    { id: 692, name: "Blows Up Everything", artistName: "USAO", level2: "12,50", noteTotal: [100, 200, 1301, 1500, 0] },
  ];
  const rinnetRating = ratingData({
    old50: [
      // 870 紫：本地定数 14.6 → rinnet 重算 17150 > 大饼 16050 → 胜出
      { musicId: 870, level: 3, techScoreMax: 1009000, isAllBreak: true, isFullCombo: true, isFullBell: true, platinumScoreMax: 3220, platinumScoreStar: 4 },
      // 638 紫（足立オウフwwww）：服务器 13.8，按本地 Act.2 13.9 重算为 16020（高于 110 紫的 15910）
      { musicId: 638, level: 3, techScoreMax: 1007705, isAllBreak: false, isFullCombo: false, isFullBell: true, platinumScoreMax: 2400, platinumScoreStar: 0 },
      // 110 紫：rinnet 15650 < 大饼 15910 → 大饼胜出
      { musicId: 110, level: 3, techScoreMax: 1000000, isAllBreak: false, isFullCombo: false, isFullBell: false, platinumScoreMax: 2000, platinumScoreStar: 0 },
      // 99999 紫（本地曲库外新歌）：回退服务器定数 14.2 → rinnet 16250 > 大饼 15650 → 胜出并借用大饼 CDN 曲绘
      { musicId: 99999, level: 3, techScoreMax: 1007500, isAllBreak: false, isFullCombo: false, isFullBell: false, platinumScoreMax: 2100, platinumScoreStar: 0 },
    ],
    new10: [
      // 1193 红（メモリア, Re:Fresh Act.2, 本地定数 13.5）：13.5 + 1.9 + 0.3 + 0.3 + 0.05 = 16.050（最高）
      { musicId: 1193, level: 2, techScoreMax: 1009000, isAllBreak: true, isFullCombo: true, isFullBell: true, platinumScoreMax: 2000, platinumScoreStar: 0 },
      // 1196 紫（Re:Fresh Act.2, 本地定数 13.5）：1007500 AB，与大饼 1005000 FB 跨服拼成 1007500 ABFB = 13.5 + 1.75 + 0.3 + 0.3 + 0.05 = 15.900
      { musicId: 1196, level: 3, techScoreMax: 1007500, isAllBreak: true, isFullCombo: true, isFullBell: false, platinumScoreMax: 2300, platinumScoreStar: 0 },
    ],
    pScore: [
      // 870 紫：本地 14.6，rinnet 4 星 852 < 大饼 5 星 1065 → 大饼胜出
      { musicId: 870, level: 3, techScoreMax: 1009000, isAllBreak: true, isFullCombo: true, isFullBell: true, platinumScoreMax: 3220, platinumScoreStar: 4 },
      // 692 红：本地 12.5，rinnet 3 星 468 > 大饼 2 星 312 → rinnet 胜出
      { musicId: 692, level: 2, techScoreMax: 1008500, isAllBreak: false, isFullCombo: false, isFullBell: false, platinumScoreMax: 2550, platinumScoreStar: 3 },
    ],
  }, remoteMusic);

  const otoProfile = {
    playerName: "大饼玩家",
    level: 120,
    playCount: 300,
    lastPlayTime: "2026-11-20    10:00:00",
    avatarUrl: "https://u.otogame.net/img/ongeki/icon_proto_1.png",
  };
  const rinProfile = normalizeProfile({
    userName: "Rin玩家",
    level: 88,
    reincarnationNum: 2,
    playCount: 150,
    lastPlayDate: "2026-11-25 18:30:00",
    cardId: 100003,
  });

  const otoJson = JSON.stringify({ data: { best_rating_list: otoBest, best_new_rating_list: otoNew, p_score_rating_list: otoPlatinum } });
  const mergedOtoPrimary = app.buildMergedThemeData(otoJson, otoProfile, rinnetRating, rinProfile, "otogame");

  assert.equal(mergedOtoPrimary.generatorName, "MiaBot · 双服");
  assert.equal(mergedOtoPrimary.profile.playerName, "大饼玩家");
  assert.equal(mergedOtoPrimary.profile.level, 120);
  assert.equal(mergedOtoPrimary.profile.playCount, 450, "总游玩次数两服相加");
  assert.equal(mergedOtoPrimary.profile.lastPlayTime, "2026-11-25    18:30:00", "最后游玩时间取较新的一边");

  assert.equal(mergedOtoPrimary.best.length, 50, "B50 上限 50 曲");
  assert.equal(mergedOtoPrimary.best[0].title, "VIIIbit Explorer", "870 取 rinnet 更高分（本地定数 14.6）");
  assert.equal(mergedOtoPrimary.best[0].constant, 14.6);
  assert.equal(mergedOtoPrimary.best[0].rating, 17150);
  assert.equal(mergedOtoPrimary.best[1].title, "双服新歌测试", "99999 曲库外新歌回退服务器定数 14.2");
  assert.equal(mergedOtoPrimary.best[1].constant, 14.2);
  assert.equal(mergedOtoPrimary.best[1].jacketUrl, `https://oss-hd1.bemanicn.com/SDDT/cover/${otoHash(99999)}.webp-thumbnail`, "曲库外胜出曲目借用大饼曲绘");
  assert.equal(mergedOtoPrimary.best[2].title, "足立オウフwwww", "638 按本地 Act.2 定数 13.9 重算为 16.020，排在 15.910 前");
  assert.equal(mergedOtoPrimary.best[2].constant, 13.9);
  assert.equal(mergedOtoPrimary.best[2].rating, 16020);
  assert.equal(mergedOtoPrimary.best[3].title, "エンドマークに希望と涙を添えて", "110 取大饼更高分");
  assert.equal(mergedOtoPrimary.best[3].rating, 15910);
  assert.equal(mergedOtoPrimary.best.filter((item) => item.title === "VIIIbit Explorer").length, 1, "同谱面去重不重复上榜");
  assert.equal("_mergeKey" in mergedOtoPrimary.best[0], false, "不泄漏内部合并字段");

  assert.equal(mergedOtoPrimary.new.length, 10, "N10 上限 10 曲");
  assert.deepEqual(
    mergedOtoPrimary.new.slice(0, 3).map((item) => [item.title, item.constant, item.rating, item.isAllBreak, item.isFullBell]),
    [
      ["メモリア", 13.5, 16050, true, true],
      ["What's up? Pop!", 13.6, 15950, true, false],
      ["poppin’ hoppin’ flappin’☆☆☆", 13.5, 15900, true, true],
    ],
    "N10 已收录 Act.2 谱面支持跨服拼灯并按本地定数重算重排"
  );
  assert.equal(mergedOtoPrimary.new.filter((item) => item.title === "poppin’ hoppin’ flappin’☆☆☆").length, 1, "N10 同谱面去重");

  assert.equal(mergedOtoPrimary.platinum.length, 50, "P50 上限 50 曲");
  assert.equal(mergedOtoPrimary.platinum[0].title, "VIIIbit Explorer", "同曲 P50 独立取大饼 5 星");
  assert.equal(mergedOtoPrimary.platinum[0].platinumScoreStar, 5);
  assert.equal(mergedOtoPrimary.platinum[0].rating, 1065);
  assert.equal(mergedOtoPrimary.platinum[1].title, "Blows Up Everything", "692 P50 取 rinnet 3 星");
  assert.equal(mergedOtoPrimary.platinum[1].platinumScoreStar, 3);
  assert.equal(mergedOtoPrimary.platinum[1].rating, 468);
  assert.equal(mergedOtoPrimary.platinum[2].title, "Falsum Atlantis.", "469 P50 按本地 Act.2 13.1 重算为 171");
  assert.equal(mergedOtoPrimary.platinum[2].constant, 13.1);
  assert.equal(mergedOtoPrimary.platinum[2].rating, 171);

  const sum = (list) => Math.floor(list.reduce((acc, item) => acc + item.rating, 0) / 50);
  assert.equal(mergedOtoPrimary.summary.bestRating, sum(mergedOtoPrimary.best));
  assert.equal(mergedOtoPrimary.summary.bestNewRating, sum(mergedOtoPrimary.new));
  assert.equal(mergedOtoPrimary.summary.pScoreRating, sum(mergedOtoPrimary.platinum));
  assert.equal(mergedOtoPrimary.summary.rating, mergedOtoPrimary.summary.bestRating + mergedOtoPrimary.summary.bestNewRating + mergedOtoPrimary.summary.pScoreRating);

  // 切到 rinnet 作为当前数据源，且 rinnet 无最后游玩时间时：头部用 rinnet、最后游玩时间退回大饼
  const rinNoLastPlay = normalizeProfile({ userName: "Rin主视角", level: 55, reincarnationNum: 1, playCount: 40, cardId: 100003 });
  const mergedRinPrimary = app.buildMergedThemeData(otoJson, otoProfile, rinnetRating, rinNoLastPlay, "rinnet");
  assert.equal(mergedRinPrimary.profile.playerName, "Rin主视角");
  assert.equal(mergedRinPrimary.profile.level, 155);
  assert.equal(mergedRinPrimary.profile.playCount, 340);
  assert.equal(mergedRinPrimary.profile.lastPlayTime, "2026-11-20    10:00:00");
  assert.match(mergedRinPrimary.profile.avatarUrl, /UI_Card_Icon_100003\.webp$/);

  // 完整 runJobData 管道验证（含 PLAYER_NAME / OUTPUT_BASE64 / CHART_SUMMARY）
  const logs = [];
  const realLog = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    await app.runJobData({
      streamOutput: true,
      playerData: {
        source: "merged",
        primarySource: "rinnet",
        otogame: { rating: JSON.parse(otoJson).data, profile: otoProfile },
        rinnet: { rating: rinnetRating, profile: rinProfile },
      },
    });
  } finally { console.log = realLog; }
  const out = logs.join("\n");
  assert.match(out, /^PLAYER_NAME:Rin玩家$/m);
  assert.match(out, /^OUTPUT_BASE64:音击双服合并分表_Rin玩家_.*:/m);
  const summary = JSON.parse(out.match(/^CHART_SUMMARY:(.+)$/m)[1]);
  assert.equal(summary.playerName, "Rin玩家");
  assert.equal(summary.playCount, 450);
  assert.deepEqual(summary.counts, { best: 50, new: 10, platinum: 50 });
  assert.equal(summary.top[0].title, "VIIIbit Explorer");
  assert.equal(app.captured.merged.generatorName, "MiaBot · 双服");
});

test("双服合并分表（方案 B）：全曲跨服拼灯（1005 FB + 10075 AB -> 10075 ABFB / AB+ FB）且 Act.1 归入 B50", async () => {
  const app = compileApp();
  const otoHash = (n) => String(n).padStart(32, "b");
  const otoProfile = {
    playerName: "跨服拼灯玩家",
    level: 66,
    playCount: 400,
    lastPlayTime: "2026-12-05    15:52:37",
    avatarUrl: "https://u.otogame.net/img/ongeki/icon_proto_1.png",
  };
  const rinProfile = normalizeProfile({
    userName: "跨服拼灯玩家",
    level: 50,
    playCount: 221,
    lastPlayDate: "2026-12-04 12:00:00",
    cardId: 100003,
  });

  // 大饼 /rating 仅包含少量高分曲，不含 1068（オーバーライド）与 638（足立オウフwwww）
  const otoRating = {
    best_rating_list: [
      // 870 紫（本地 14.6）：大饼打出 1007500 AB（无 FB），rinnet 全量导出里有 1005000 FB → 跨服拼成 1007500 ABFB（17.000）
      {
        music_id: 870, difficulty_id: 3, score: 1007500, rating: 16950,
        is_all_break: true, is_full_combo: true, is_full_bell: false,
        platinum_score_star: 3, platinum_score_max: 3000, platinum_score_theory: 3316,
        music: { music_id: otoHash(870), name: "VIIIbit Explorer", artist: "Lime", level_info: { difficulty: 3, level: 21 } },
      },
    ],
    best_new_rating_list: [
      // 本地曲库外的大饼 Act.2 新歌（如 零號車輪 13.6 1008736 ABFB -> 16123 -> N10 3224）：保持在 N10
      {
        music_id: 98888, difficulty_id: 3, score: 1008736, rating: 3224,
        is_all_break: true, is_full_combo: true, is_full_bell: true,
        platinum_score_star: 0, platinum_score_max: 2400, platinum_score_theory: 0,
        music: { music_id: otoHash(98888), name: "零號車輪", artist: "Act2Artist", level_info: { difficulty: 3, level: 19 } },
      },
    ],
    p_score_rating_list: [],
  };

  // 大饼全曲记录（apiRecordList）：包含未进大饼 B50 的 1068（オーバーライド 1005000 FB）与 638（足立 1005000 FB）
  const otogameRecords = [
    {
      music: { music_id: otoHash(1068), name: "オーバーライド", artist: "吉田夜世" },
      level_info: { difficulty: 3 },
      score: { tech_score_max: 1005000, is_all_break: false, is_full_combo: false, is_full_bell: true, platinum_score_star: 1, platinum_score_max: 2700 },
    },
    {
      music: { music_id: otoHash(638), name: "足立オウフwwww", artist: "笑う角を曲がる" },
      level_info: { difficulty: 3 },
      score: { tech_score_max: 1005000, is_all_break: false, is_full_combo: false, is_full_bell: true, platinum_score_star: 0, platinum_score_max: 2100 },
    },
  ];

  // rinnet：new10 里误放了 Act.1 的 1068（オーバーライド 1007500 AB，无 FB）；
  // export 里还有 638（1010000 AB+ 无 FB）与 870（1005000 FB，未进 rinnet B50）
  const rinSnap = buildRatingSnapshot(
    {
      old50: [],
      new10: [
        { musicId: 1068, level: 3, techScoreMax: 1007500, isAllBreak: true, isFullCombo: true, isFullBell: false, platinumScoreMax: 2875, platinumScoreStar: 2 },
      ],
      pScore: [],
    },
    [],
    {
      userMusicDetailList: [
        { musicId: 1068, level: 3, techScoreMax: 1007500, isAllBreak: true, isFullCombo: true, isFullBell: false, platinumScoreMax: 2875, platinumScoreStar: 2 },
        { musicId: 638, level: 3, techScoreMax: 1010000, isAllBreak: true, isFullCombo: true, isFullBell: false, platinumScoreMax: 2560, platinumScoreStar: 5 },
        { musicId: 870, level: 3, techScoreMax: 1005000, isAllBreak: false, isFullCombo: false, isFullBell: true, platinumScoreMax: 2800, platinumScoreStar: 2 },
      ],
    }
  );

  assert.equal(rinSnap.rating.best_new_rating_list.length, 0, "单服 rinnet 快照也不再把 Act.1 算入 N10");
  assert.ok(rinSnap.rating.best_rating_list.some((x) => x.song_id === 1068), "单服 rinnet 快照把 オーバーライド 放入 B50");

  const merged = app.buildMergedThemeData(
    JSON.stringify({ data: otoRating }),
    otoProfile,
    rinSnap.rating,
    rinProfile,
    "otogame",
    { otogameRecords, rinnetRecords: rinSnap.allCharts }
  );

  // 1. PC 累加
  assert.equal(merged.profile.playCount, 621);

  // 2. Act.1（オーバーライド）从 N10 移入 B50，N10 仅剩大饼的 Act.2 新歌 零號車輪
  assert.deepEqual(merged.new.map((x) => x.title), ["零號車輪"]);
  assert.equal(merged.new.some((x) => x.title === "オーバーライド"), false);

  // 3. 870 紫：大饼 1007500 AB + rinnet 导出 1005000 FB -> 1007500 ABFB（14.6 + 1.75 + 0.3 + 0.3 + 0.05 = 17.000）
  const s870 = merged.best.find((x) => x.title === "VIIIbit Explorer");
  assert.equal(s870.score, 1007500);
  assert.equal(s870.isAllBreak, true);
  assert.equal(s870.isFullCombo, true);
  assert.equal(s870.isFullBell, true);
  assert.equal(s870.rating, 17000);

  // 4. 638 紫（足立オウフwwww, 本地 13.9）：rinnet 1010000 AB+ + 大饼全曲 1005000 FB -> 1010000 AB+ FB（13.9 + 2.0 + 0.3 + 0.35 + 0.05 = 16.600）
  const s638 = merged.best.find((x) => x.title === "足立オウフwwww");
  assert.equal(s638.score, 1010000);
  assert.equal(s638.isAllBreak, true);
  assert.equal(s638.isFullBell, true);
  assert.equal(s638.rating, 16600);

  // 5. 1068 紫（オーバーライド, 本地 13.7）：rinnet 1007500 AB + 大饼全曲 1005000 FB -> 1007500 ABFB（13.7 + 1.75 + 0.3 + 0.3 + 0.05 = 16.100），且归入 B50
  const s1068 = merged.best.find((x) => x.title === "オーバーライド");
  assert.equal(s1068.score, 1007500);
  assert.equal(s1068.isAllBreak, true);
  assert.equal(s1068.isFullCombo, true);
  assert.equal(s1068.isFullBell, true);
  assert.equal(s1068.rating, 16100);

  // 6. P50 同步融合两服全曲白金高星（638 紫 5★ 13.9^2*5=966，870 紫 3★ 14.6^2*3=639，1068 紫 2★ 13.7^2*2=375）
  assert.deepEqual(
    merged.platinum.map((x) => [x.title, x.platinumScoreStar, x.platinumScoreMax, x.rating]),
    [
      ["足立オウフwwww", 5, 2560, 966],
      ["VIIIbit Explorer", 3, 3000, 639],
      ["オーバーライド", 2, 2875, 375],
    ]
  );

  // 7. runJobData 管道透传 otogame.records 与 rinnet.allCharts
  await app.runJobData({
    streamOutput: true,
    playerData: {
      source: "merged",
      primarySource: "otogame",
      otogame: { rating: otoRating, profile: otoProfile, records: otogameRecords },
      rinnet: { rating: rinSnap.rating, allCharts: rinSnap.allCharts, profile: rinProfile },
    },
  });
  const piped1068 = app.captured.merged.best.find((x) => x.title === "オーバーライド");
  assert.equal(piped1068.score, 1007500);
  assert.equal(piped1068.isAllBreak, true);
  assert.equal(piped1068.isFullBell, true);
  assert.equal(piped1068.rating, 16100);
});
