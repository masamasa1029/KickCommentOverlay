// ==UserScript==
// @name         Kickコメントオーバーレイ
// @namespace    masamasa1029.kick-comment-overlay
// @description  Kick のコメントを、動画の左端または右端に縦リストで重ねて表示します（コメントは Pusher から取得、アーカイブ対応）。
// @match        https://kick.com/*
// @version      0.1.4
// @updateURL    https://raw.githubusercontent.com/masamasa1029/KickCommentOverlay/main/KickCommentOverlay.user.js
// @downloadURL  https://raw.githubusercontent.com/masamasa1029/KickCommentOverlay/main/KickCommentOverlay.user.js
// @author       masamasa1029
// @license      MIT
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  "use strict";

  /*
   * 用語ガイド:
   * slug       : Kick のチャンネルID文字列。URL の kick.com/<slug> の部分。
   * Pusher     : Kick のチャットが使っているリアルタイム配信の仕組み。
   *              WebSocket で接続してコメントを受け取れる。
   * エモート   : Kick のスタンプ画像。本文中では [emote:数字ID:名前] という
   *              トークン（目印の文字列）で届く。
   * パネル     : 動画の上に重ねるコメント一覧の枠。マウス操作は素通しする。
   * 連投規制   : 同じ人の同じ文の繰り返しや、短時間の大量投稿を
   *              表示から外す仕組み。
   * アーカイブ : 過去配信の動画ページ（kick.com/<slug>/videos/<uuid>）。
   *              チャットリプレイを再生位置に合わせて表示する。
   *
   * コメント取得は KickCommentScrollApi（ニコニコ風スクロール版）と
   * 同じ経路で、表示と設定は KickCommentViewer に合わせている。
   * Twitch 版（TwitchCommentOverlay）と同じ作りで、取得部分だけが違う。
   */

  const SCRIPT_NAME = "KickCommentOverlay";
  const SETTINGS_KEY = `${SCRIPT_NAME}.settings.v1`;
  const STYLE_ID = `${SCRIPT_NAME}Style`;

  /** 保持するコメント行の上限。超えた分は古い方から外す。 */
  const MAX_COMMENT_ROWS = 300;
  /** 取り込み済みメッセージ ID の保持上限。 */
  const SEEN_MESSAGE_ID_LIMIT = 2000;

  const DEFAULT_SETTINGS = Object.freeze({
    show: true,
    // パネルの配置と大きさ。
    side: "right", // "left" か "right"
    panelWidth: 380, // px
    panelHeightPercent: 100, // 動画の高さに対する割合（%）
    panelMargin: 12, // 動画の端から開ける余白（px）
    // KickCommentViewer と同じ表示設定。
    hideSenderName: true,
    hideEmote: false,
    spamFilterEnabled: false,
    showModerationMessages: false,
    hideBotComments: true,
    extraBotNames: "",
    deletedCommentMode: "strikethrough", // "hide" / "show" / "strikethrough"
    textColor: "#ffffff",
    backgroundColor: "#000000",
    linkColor: "#aaaaaa",
    // 背景は動画が透けて見えるよう、初期値は半透明にする。
    backgroundOpacity: 30, // 0〜100
    textOpacity: 100, // 0〜100
    fontWeight: "normal", // "normal" か "bold"
    fontSize: 18,
    commentGap: 12,
    smoothScroll: true,
  });

  let config = loadSettings();

  // プレイヤーとパネルの状態。
  let video = null;
  let panel = null;
  let commentList = null;
  let commentInner = null;
  let currentUrl = location.href;
  let resizeObserver = null;
  let resizeObservedVideo = null;
  let smoothScrollFrameId = null;
  let smoothScrollLastTimestamp = null;

  const spamFilter = createSpamFilter();

  /** チャンネル名として認めない予約パス（チャンネル名ではないもの）。 */
  const RESERVED_PATHS = new Set([
    "categories",
    "category",
    "following",
    "search",
    "settings",
    "video",
    "videos",
  ]);

  /** Pusher の予備キーとクラスタ（realtime 窓口が使えないとき用）。 */
  const FALLBACK_PUSHER_APP_KEY = "34bf7a0ff419a2a775b9";
  const FALLBACK_PUSHER_CLUSTER = "us2";

  /** Pusher 接続とアーカイブ取得の状態。 */
  const apiState = {
    slug: null, // 現在接続しているチャンネル slug
    socket: null, // Pusher WebSocket
    reconnectTimerId: null,
    reconnectDelayMs: 1000,
    pingTimerId: null,
    generation: 0, // チャンネル切り替えのたびに増やし、古い取得結果を捨てる
    seenMessageIds: new Set(),
    archive: null, // アーカイブ再生中の状態（startArchive を参照）
    archiveUuid: null, // 取得を試みたアーカイブ uuid（失敗時の再試行抑制）
    archiveRetryUuid: null, // 開始に失敗したアーカイブ uuid（再試行待ちの対象）
    archiveRetryAt: 0, // 上の uuid を再試行してよい時刻（連打防止）
  };

  // ---------------------------------------------------------------------------
  // 設定の読み書き
  // ---------------------------------------------------------------------------

  /**
   * 保存済み設定を読み込む。無ければ既定値。
   *
   * @returns {object} 設定
   */
  function loadSettings() {
    let stored = {};
    try {
      stored = GM_getValue(SETTINGS_KEY, {});
    } catch (error) {
      console.warn(`${SCRIPT_NAME}: 設定を読み込めませんでした`, error);
    }
    return normalizeSettings(stored);
  }

  /**
   * 設定を保存する。
   */
  function saveSettings() {
    try {
      GM_setValue(SETTINGS_KEY, config);
    } catch (error) {
      console.warn(`${SCRIPT_NAME}: 設定を保存できませんでした`, error);
    }
  }

  /**
   * 設定値を、型と範囲が正しい形へそろえる。
   * 保存値やフォーム入力が壊れていても、既定値へ倒して動かす。
   *
   * @param {object} value 元の設定値
   * @returns {object} そろえた設定
   */
  function normalizeSettings(value) {
    const raw = value && typeof value === "object" ? value : {};
    return {
      show: booleanSetting(raw.show, DEFAULT_SETTINGS.show),
      side: optionSetting(raw.side, DEFAULT_SETTINGS.side, ["left", "right"]),
      panelWidth: numberSetting(
        raw.panelWidth,
        DEFAULT_SETTINGS.panelWidth,
        160,
        1600,
        true,
      ),
      panelHeightPercent: numberSetting(
        raw.panelHeightPercent,
        DEFAULT_SETTINGS.panelHeightPercent,
        20,
        100,
        true,
      ),
      panelMargin: numberSetting(
        raw.panelMargin,
        DEFAULT_SETTINGS.panelMargin,
        0,
        200,
        true,
      ),
      hideSenderName: booleanSetting(
        raw.hideSenderName,
        DEFAULT_SETTINGS.hideSenderName,
      ),
      hideEmote: booleanSetting(raw.hideEmote, DEFAULT_SETTINGS.hideEmote),
      spamFilterEnabled: booleanSetting(
        raw.spamFilterEnabled,
        DEFAULT_SETTINGS.spamFilterEnabled,
      ),
      showModerationMessages: booleanSetting(
        raw.showModerationMessages,
        DEFAULT_SETTINGS.showModerationMessages,
      ),
      hideBotComments: booleanSetting(
        raw.hideBotComments,
        DEFAULT_SETTINGS.hideBotComments,
      ),
      extraBotNames: stringSetting(
        raw.extraBotNames,
        DEFAULT_SETTINGS.extraBotNames,
        500,
      ),
      deletedCommentMode: optionSetting(
        raw.deletedCommentMode,
        DEFAULT_SETTINGS.deletedCommentMode,
        ["hide", "show", "strikethrough"],
      ),
      textColor: colorSetting(raw.textColor, DEFAULT_SETTINGS.textColor),
      backgroundColor: colorSetting(
        raw.backgroundColor,
        DEFAULT_SETTINGS.backgroundColor,
      ),
      linkColor: colorSetting(raw.linkColor, DEFAULT_SETTINGS.linkColor),
      backgroundOpacity: numberSetting(
        raw.backgroundOpacity,
        DEFAULT_SETTINGS.backgroundOpacity,
        0,
        100,
        true,
      ),
      textOpacity: numberSetting(
        raw.textOpacity,
        DEFAULT_SETTINGS.textOpacity,
        0,
        100,
        true,
      ),
      fontWeight: optionSetting(
        raw.fontWeight,
        DEFAULT_SETTINGS.fontWeight,
        ["normal", "bold"],
      ),
      fontSize: numberSetting(
        raw.fontSize,
        DEFAULT_SETTINGS.fontSize,
        10,
        48,
        true,
      ),
      commentGap: numberSetting(
        raw.commentGap,
        DEFAULT_SETTINGS.commentGap,
        0,
        60,
        true,
      ),
      smoothScroll: booleanSetting(
        raw.smoothScroll,
        DEFAULT_SETTINGS.smoothScroll,
      ),
    };
  }

  /**
   * 数値設定を範囲内へ収める。
   *
   * @param {*} value 元の値
   * @param {number} fallback 使えないときの既定値
   * @param {number} min 最小値
   * @param {number} max 最大値
   * @param {boolean} integer 整数へ丸めるか
   * @returns {number} そろえた数値
   */
  function numberSetting(value, fallback, min, max, integer = false) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    const clamped = Math.min(max, Math.max(min, number));
    return integer ? Math.round(clamped) : clamped;
  }

  /**
   * 真偽値設定をそろえる。
   *
   * @param {*} value 元の値
   * @param {boolean} fallback 使えないときの既定値
   * @returns {boolean} そろえた真偽値
   */
  function booleanSetting(value, fallback) {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "1" || value === 1) return true;
    if (value === "false" || value === "0" || value === 0) return false;
    return fallback;
  }

  /**
   * 選択肢設定をそろえる。
   *
   * @param {*} value 元の値
   * @param {string} fallback 使えないときの既定値
   * @param {string[]} options 認める選択肢
   * @returns {string} そろえた選択肢
   */
  function optionSetting(value, fallback, options) {
    return options.includes(value) ? value : fallback;
  }

  /**
   * 文字列設定をそろえる。
   *
   * @param {*} value 元の値
   * @param {string} fallback 使えないときの既定値
   * @param {number} maxLength 最大の長さ
   * @returns {string} そろえた文字列
   */
  function stringSetting(value, fallback, maxLength) {
    return typeof value === "string" ? value.slice(0, maxLength) : fallback;
  }

  /**
   * 色設定を #rrggbb 形式へそろえる（色入力欄がこの形式のため）。
   *
   * @param {*} value 元の値
   * @param {string} fallback 使えないときの既定値
   * @returns {string} #rrggbb 形式の色
   */
  function colorSetting(value, fallback) {
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
      ? value.toLowerCase()
      : fallback;
  }

  /**
   * #rrggbb 形式の色に不透明度を付けて、CSS の rgba() 文字列にする。
   *
   * @param {string} hexColor #rrggbb 形式の色
   * @param {number} opacityPercent 不透明度（0〜100。100で不透明）
   * @returns {string} rgba() 文字列
   */
  function hexColorToRgba(hexColor, opacityPercent) {
    const colorMatch = String(hexColor).match(/^#([0-9a-fA-F]{6})$/);
    if (!colorMatch) return hexColor;
    const red = parseInt(colorMatch[1].slice(0, 2), 16);
    const green = parseInt(colorMatch[1].slice(2, 4), 16);
    const blue = parseInt(colorMatch[1].slice(4, 6), 16);
    const clampedPercent = Math.min(
      100,
      Math.max(0, Number.isFinite(opacityPercent) ? opacityPercent : 100),
    );
    return `rgba(${red}, ${green}, ${blue}, ${Math.round(clampedPercent) / 100})`;
  }


  // ---------------------------------------------------------------------------
  // URL 判定とコメント本文の分解
  // ---------------------------------------------------------------------------

  /**
   * 現在の URL からチャンネル slug を取り出す。
   * kick.com/<slug> 形式で、予約パスでなければ slug とみなす。
   *
   * @returns {string|null} slug。チャンネルページでなければ null
   */
  function slugFromLocation() {
    const pathParts = location.pathname
      .split("/")
      .filter((part) => part !== "");
    if (pathParts.length !== 1) return null;
    const slug = decodeURIComponent(pathParts[0]);
    if (!/^[A-Za-z0-9_-]+$/.test(slug)) return null;
    if (RESERVED_PATHS.has(slug.toLowerCase())) return null;
    return slug;
  }

  /**
   * 現在の URL からアーカイブ動画の情報を取り出す。
   * kick.com/<slug>/videos/<uuid> 形式。
   *
   * @returns {{slug: string, uuid: string}|null}
   */
  function archiveFromLocation() {
    const pathParts = location.pathname
      .split("/")
      .filter((part) => part !== "");
    if (pathParts.length !== 3 || pathParts[1] !== "videos") return null;
    const slug = decodeURIComponent(pathParts[0]);
    const uuid = pathParts[2];
    if (!/^[A-Za-z0-9_-]+$/.test(slug)) return null;
    if (!/^[0-9a-fA-F-]{36}$/.test(uuid)) return null;
    return { slug, uuid };
  }

  /**
   * テキストを、通常テキストと URL の部品に分解する。
   * URL 末尾の句読点や閉じ括弧は、文の一部とみなして URL から外す。
   *
   * @param {string} text 対象テキスト
   * @returns {Array<{kind: string, text: string}>} 部品の並び
   */
  function splitTextWithUrls(text) {
    const parts = [];
    const urlPattern = /https?:\/\/[^\s<>"'。、）」』】)\]}]+/g;
    let lastIndex = 0;
    let match;
    while ((match = urlPattern.exec(text)) !== null) {
      let urlText = match[0];
      const trailingPunctuation = urlText.match(/[.,;:!?。、）」』】]+$/);
      if (trailingPunctuation) {
        urlText = urlText.slice(0, -trailingPunctuation[0].length);
      }
      if (match.index > lastIndex) {
        parts.push({ kind: "text", text: text.slice(lastIndex, match.index) });
      }
      parts.push({ kind: "url", text: urlText });
      lastIndex = match.index + urlText.length;
      urlPattern.lastIndex = lastIndex;
    }
    if (lastIndex < text.length) {
      parts.push({ kind: "text", text: text.slice(lastIndex) });
    }
    return parts;
  }

  /**
   * コメント本文を、通常テキストとエモート画像の部品に分解する。
   * エモートは [emote:数字ID:名前] トークンで届くので画像部品にする。
   *
   * @param {string} content コメント本文
   * @returns {Array<{kind: string, text?: string, name?: string, url?: string}>}
   *   部品の並び
   */
  function buildCommentParts(content) {
    const parts = [];
    const emotePattern = /\[emote:(\d+):([^\]]+)\]/g;
    let lastIndex = 0;
    let match;
    while ((match = emotePattern.exec(content)) !== null) {
      if (match.index > lastIndex) {
        parts.push({ kind: "text", text: content.slice(lastIndex, match.index) });
      }
      parts.push({
        kind: "emote",
        name: match[2],
        url: `https://files.kick.com/emotes/${match[1]}/fullsize`,
      });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < content.length) {
      parts.push({ kind: "text", text: content.slice(lastIndex) });
    }
    return parts;
  }

  /**
   * Kick のコメント（ライブのイベント・アーカイブ取得のどちらも同じ形）を、
   * 表示側で使う形へそろえる。
   *
   * @param {object} rawMessage Kick のコメント
   * @returns {{id: string|null, content: string, sender: object}}
   */
  function normalizeMessage(rawMessage) {
    const message =
      rawMessage && typeof rawMessage === "object" ? rawMessage : {};
    const sender =
      message.sender && typeof message.sender === "object"
        ? message.sender
        : {};
    const identity =
      sender.identity && typeof sender.identity === "object"
        ? sender.identity
        : {};
    const badges = Array.isArray(identity.badges) ? identity.badges : [];
    return {
      id: typeof message.id === "string" ? message.id : null,
      content: typeof message.content === "string" ? message.content : "",
      sender: {
        username: typeof sender.username === "string" ? sender.username : "",
        slug: typeof sender.slug === "string" ? sender.slug : "",
        color: typeof identity.color === "string" ? identity.color : null,
        badgeTypes: badges
          .map((badge) =>
            badge && typeof badge === "object" ? badge.type : null,
          )
          .filter((badgeType) => typeof badgeType === "string"),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 表示フィルター（連投規制・Bot・非表示リスト・BAN通知）
  // ---------------------------------------------------------------------------

  /**
   * 連投荒らし規制の判定器を作る。
   *
   * 規制の内容:
   *   - 同じ投稿者が同じ本文を10秒以内に繰り返したら、2回目以降を外す。
   *   - 同じ投稿者が3秒の間に6件以上送ったら、6件目以降を外す。
   *
   * @returns {{shouldSuppress: function(string, string, number): boolean,
   *   reset: function(): void}} 判定器
   */
  function createSpamFilter() {
    const recentMessagesBySender = new Map();

    /**
     * このコメントを表示から外すべきか判定する。
     *
     * @param {string} senderKey 投稿者のキー
     * @param {string} content 本文
     * @param {number} nowMilliseconds 現在時刻（ミリ秒）
     * @returns {boolean} 外すべきなら true
     */
    function shouldSuppress(senderKey, content, nowMilliseconds) {
      const recentMessages = (
        recentMessagesBySender.get(senderKey) || []
      ).filter((entry) => nowMilliseconds - entry.timeMilliseconds < 10000);

      const isSameContentRepeated = recentMessages.some(
        (entry) => entry.content === content,
      );
      const messagesWithinThreeSeconds = recentMessages.filter(
        (entry) => nowMilliseconds - entry.timeMilliseconds < 3000,
      ).length;

      recentMessages.push({ content, timeMilliseconds: nowMilliseconds });
      recentMessagesBySender.set(senderKey, recentMessages);

      return isSameContentRepeated || messagesWithinThreeSeconds >= 5;
    }

    /**
     * 判定の記録を空にする（チャンネル切り替え時）。
     */
    function reset() {
      recentMessagesBySender.clear();
    }

    return { shouldSuppress, reset };
  }

  /**
   * 投稿者が Bot かどうかを判定する。
   *
   * 判定材料:
   *   - Kick の Bot バッジ（identity.badges の type が "bot"）
   *   - よく知られた Bot アカウント名（KickBot、BotRix）
   *
   * @param {{username: string, slug: string, badgeTypes: string[]}} sender 投稿者
   * @returns {boolean} Bot なら true
   */
  function isBotSender(sender) {
    if (!sender) return false;
    const badgeTypes = Array.isArray(sender.badgeTypes)
      ? sender.badgeTypes
      : [];
    if (badgeTypes.includes("bot")) return true;
    const knownBotNames = new Set(["kickbot", "botrix"]);
    const senderNames = [sender.username, sender.slug]
      .filter((name) => typeof name === "string")
      .map((name) => name.toLowerCase());
    return senderNames.some((name) => knownBotNames.has(name));
  }

  /**
   * 投稿者が「非表示にする名前」リストに入っているかを判定する。
   * Bot 非表示設定とは独立に、常時適用される NG リストとして使う。
   *
   * @param {{username: string, slug: string}} sender 投稿者
   * @param {string} hiddenNamesText 隠す名前の文字列（カンマ・空白区切り）
   * @returns {boolean} リストに入っていれば true
   */
  function isHiddenNameSender(sender, hiddenNamesText) {
    if (!sender) return false;
    const hiddenNames = new Set(
      String(hiddenNamesText || "")
        .split(/[,、\s]+/)
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== ""),
    );
    if (hiddenNames.size === 0) return false;
    const senderNames = [sender.username, sender.slug]
      .filter((name) => typeof name === "string")
      .map((name) => name.toLowerCase());
    return senderNames.some((name) => hiddenNames.has(name));
  }


  /**
   * 名前の色を設定していない投稿者へ、既定のパレットから色を割り当てる。
   * 同じ slug にはいつも同じ色になる。
   *
   * @param {string} slug 投稿者の slug
   * @returns {string} #rrggbb 形式の色
   */
  function defaultNameColor(slug) {
    const palette = [
      "#ff0000",
      "#0000ff",
      "#00ff00",
      "#b22222",
      "#ff7f50",
      "#9acd32",
      "#ff4500",
      "#2e8b57",
      "#daa520",
      "#d2691e",
      "#5f9ea0",
      "#1e90ff",
      "#ff69b4",
      "#8a2be2",
      "#00ff7f",
    ];
    const slugText = String(slug || "");
    let hashValue = 0;
    for (let index = 0; index < slugText.length; index += 1) {
      hashValue += slugText.charCodeAt(index);
    }
    return palette[hashValue % palette.length];
  }



  /**
   * BAN・タイムアウト・解除イベントの表示文面を作る。
   *
   * Kick のイベント内容:
   *   UserBannedEvent   : user（対象）、banned_by（実行者）、
   *                       expires_at（期限。無ければ永久BAN、あればタイムアウト）
   *   UserUnbannedEvent : user（対象）、unbanned_by（実行者）
   *
   * @param {string} eventKind "banned" か "unbanned"
   * @param {object} eventData イベントの中身
   * @param {number} nowMilliseconds 現在時刻（ミリ秒。タイムアウト残り時間の計算用）
   * @returns {string|null} 表示文面。対象が分からなければ null
   */
  function buildModerationMessage(eventKind, eventData, nowMilliseconds) {
    if (!eventData || !eventData.user) return null;
    const targetName =
      eventData.user.username || eventData.user.slug || "不明なユーザー";
    const actor =
      eventKind === "banned" ? eventData.banned_by : eventData.unbanned_by;
    const actorSuffix =
      actor && (actor.username || actor.slug)
        ? `（${actor.username || actor.slug}）`
        : "";

    if (eventKind === "unbanned") {
      return `${targetName} のBAN・タイムアウトが解除されました${actorSuffix}`;
    }
    if (eventData.expires_at) {
      const remainingMinutes = Math.round(
        (Date.parse(eventData.expires_at) - nowMilliseconds) / 60000,
      );
      const durationText =
        Number.isFinite(remainingMinutes) && remainingMinutes >= 1
          ? `（約${remainingMinutes}分間）`
          : "";
      return `${targetName} がタイムアウトされました${durationText}${actorSuffix}`;
    }
    return `${targetName} がBANされました${actorSuffix}`;
  }

  /**
   * MessageDeletedEvent から、削除されたコメントの ID を取り出す。
   *
   * Kick のイベント内容は { id: イベント自体のID, message: { id: 削除された
   * コメントのID } } で、先頭の id はコメントの ID ではない。ここを取り違えると
   * 削除されたコメントが画面に残り続ける（NGワード等で Bot が消したコメント）。
   *
   * @param {object} eventData イベントの中身
   * @returns {string|null} 削除されたコメントの ID。分からなければ null
   */
  function extractDeletedMessageId(eventData) {
    if (!eventData || typeof eventData !== "object") return null;
    if (eventData.message && typeof eventData.message.id === "string") {
      return eventData.message.id;
    }
    if (typeof eventData.message_id === "string") {
      return eventData.message_id;
    }
    return null;
  }

  /**
   * 滑らかスクロールの次の位置を計算する。
   * 残りの距離に対して一定割合だけ進むため、最初は速く、
   * 最下部へ近づくほどゆっくりになる（行き過ぎることはない）。
   *
   * @param {number} currentScrollTop 現在のスクロール位置（px）
   * @param {number} targetScrollTop 目標のスクロール位置（px）
   * @param {number} elapsedMilliseconds 前回の描画からの経過時間（ミリ秒）
   * @returns {number} 次のスクロール位置（px）
   */
  function calculateSmoothScrollTop(
    currentScrollTop,
    targetScrollTop,
    elapsedMilliseconds,
  ) {
    const remainingDistance = targetScrollTop - currentScrollTop;
    if (Math.abs(remainingDistance) <= 0.5) return targetScrollTop;
    // 描画が長く止まっていた場合でも、一気に飛ばないよう経過時間を抑える。
    const cappedElapsedMilliseconds = Math.min(
      Math.max(elapsedMilliseconds, 0),
      50,
    );
    const progressRatio = 1 - Math.exp(-cappedElapsedMilliseconds / 90);
    const nextScrollTop = currentScrollTop + remainingDistance * progressRatio;
    if (Math.abs(targetScrollTop - nextScrollTop) <= 0.5) {
      return targetScrollTop;
    }
    return nextScrollTop;
  }


  // ---------------------------------------------------------------------------
  // コメント取得（ライブは Pusher、アーカイブは時刻指定取得）
  // ---------------------------------------------------------------------------

  /**
   * Pusher から届いたイベントを処理する。
   *
   * @param {{event: string, data: string}} pusherMessage 受信した JSON
   */
  function handlePusherMessage(pusherMessage) {
    const eventName = pusherMessage.event;
    let eventData = null;
    try {
      eventData =
        typeof pusherMessage.data === "string"
          ? JSON.parse(pusherMessage.data)
          : pusherMessage.data;
    } catch {
      return;
    }

    if (eventName === "pusher:ping") {
      if (apiState.socket && apiState.socket.readyState === WebSocket.OPEN) {
        apiState.socket.send(
          JSON.stringify({ event: "pusher:pong", data: {} }),
        );
      }
      return;
    }

    if (eventName === "App\\Events\\ChatMessageEvent" && eventData) {
      appendComment(normalizeMessage(eventData));
      return;
    }

    if (eventName === "App\\Events\\MessageDeletedEvent" && eventData) {
      const deletedMessageId = extractDeletedMessageId(eventData);
      if (deletedMessageId && commentInner) {
        const deletedElement = commentInner.querySelector(
          `[data-message-id="${CSS.escape(deletedMessageId)}"]`,
        );
        if (deletedElement) applyDeletedCommentMode(deletedElement);
      }
      return;
    }

    if (
      (eventName === "App\\Events\\UserBannedEvent" ||
        eventName === "App\\Events\\UserUnbannedEvent") &&
      eventData
    ) {
      const moderationMessage = buildModerationMessage(
        eventName === "App\\Events\\UserBannedEvent" ? "banned" : "unbanned",
        eventData,
        Date.now(),
      );
      if (moderationMessage && config.showModerationMessages) {
        appendSystemRow(moderationMessage);
      }
      return;
    }

    if (eventName === "App\\Events\\ChatroomClearEvent") {
      clearComments();
      apiState.seenMessageIds.clear();
      appendSystemRow("チャットがクリアされました");
    }
  }

  /**
   * Pusher の接続情報（キーとクラスタ）を realtime 窓口へ問い合わせる。
   * 失敗したら予備キーを使う。
   *
   * @param {number} channelId チャンネルID
   * @returns {Promise<{appKey: string, cluster: string}>}
   */
  async function fetchPusherConnection(channelId) {
    try {
      const response = await fetch(
        `https://web.kick.com/api/v1/realtime/channels/${channelId}/chat/connection`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client: { id: `kick-comment-overlay-${Date.now()}`, type: "web" },
            capabilities: { accepted_providers: [{ provider: "pusher" }] },
          }),
        },
      );
      if (response.ok) {
        const responseJson = await response.json();
        const connections = responseJson?.data?.connections ?? [];
        const pusherConnection = connections.find(
          (connection) => connection.provider === "pusher",
        );
        const credentials = pusherConnection?.credentials;
        if (credentials?.app_key && credentials?.cluster) {
          return { appKey: credentials.app_key, cluster: credentials.cluster };
        }
      }
    } catch {
      // 予備キーへ落とす。
    }
    return { appKey: FALLBACK_PUSHER_APP_KEY, cluster: FALLBACK_PUSHER_CLUSTER };
  }

  /**
   * Pusher へ接続してチャットルームを購読する。
   * 切れたら指数バックオフで再接続する（上限30秒）。
   *
   * @param {number} channelId チャンネルID
   * @param {number} chatroomId チャットルームID
   * @param {number} generation 接続開始時の世代番号
   */
  async function connectChatSocket(channelId, chatroomId, generation) {
    const { appKey, cluster } = await fetchPusherConnection(channelId);
    if (generation !== apiState.generation) return;

    const socket = new WebSocket(
      `wss://ws-${cluster}.pusher.com/app/${appKey}` +
        "?protocol=7&client=js&version=8.4.0&flash=false",
    );
    apiState.socket = socket;

    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          event: "pusher:subscribe",
          data: { channel: `chatrooms.${chatroomId}.v2`, auth: "" },
        }),
      );
      apiState.reconnectDelayMs = 1000;
      if (apiState.pingTimerId !== null) clearInterval(apiState.pingTimerId);
      apiState.pingTimerId = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ event: "pusher:ping", data: {} }));
        }
      }, 30000);
    };

    socket.onmessage = (event) => {
      let pusherMessage = null;
      try {
        pusherMessage = JSON.parse(event.data);
      } catch {
        return;
      }
      handlePusherMessage(pusherMessage);
    };

    socket.onclose = () => {
      if (apiState.pingTimerId !== null) {
        clearInterval(apiState.pingTimerId);
        apiState.pingTimerId = null;
      }
      if (generation !== apiState.generation) return;
      apiState.reconnectTimerId = setTimeout(() => {
        connectChatSocket(channelId, chatroomId, generation);
      }, apiState.reconnectDelayMs);
      apiState.reconnectDelayMs = Math.min(apiState.reconnectDelayMs * 2, 30000);
    };

    socket.onerror = () => {
      socket.close();
    };
  }

  /**
   * API 接続を止める（チャンネル切り替え・離脱時）。
   */
  function disconnectApi() {
    apiState.generation += 1;
    apiState.slug = null;
    if (apiState.reconnectTimerId !== null) {
      clearTimeout(apiState.reconnectTimerId);
      apiState.reconnectTimerId = null;
    }
    if (apiState.pingTimerId !== null) {
      clearInterval(apiState.pingTimerId);
      apiState.pingTimerId = null;
    }
    if (apiState.socket) {
      apiState.socket.onclose = null;
      apiState.socket.close();
      apiState.socket = null;
    }
    if (apiState.archive?.timerId != null) {
      clearInterval(apiState.archive.timerId);
    }
    apiState.archive = null;
    apiState.archiveUuid = null;
    apiState.seenMessageIds.clear();
    spamFilter.reset();
  }

  /**
   * 現在の URL のチャンネルへ API 接続する。
   * 既に同じ slug へ接続中なら何もしない。
   */
  async function ensureApiConnection() {
    const archive = archiveFromLocation();
    if (archive) {
      if (apiState.archiveUuid === archive.uuid) return;
      // 開始に失敗した直後は少し待ってから再試行する（連打防止）。
      if (
        apiState.archiveRetryUuid === archive.uuid &&
        Date.now() < apiState.archiveRetryAt
      ) {
        return;
      }
      disconnectApi();
      clearComments();
      apiState.archiveUuid = archive.uuid;
      apiState.slug = archive.slug;
      const generation = apiState.generation;
      try {
        await startArchive(archive.slug, archive.uuid, generation);
        if (generation !== apiState.generation) return;
        if (apiState.archive) {
          apiState.archiveRetryUuid = null;
          apiState.archiveRetryAt = 0;
        } else {
          // 開始時刻が見つからない等で開始できなかった。archiveUuid を
          // 残すとリロードまで二度と試みないので、待って再試行できる
          // ように戻す（配信終了直後で一覧に載っていない場合にも効く）。
          apiState.slug = null;
          apiState.archiveUuid = null;
          apiState.archiveRetryUuid = archive.uuid;
          apiState.archiveRetryAt = Date.now() + 30000;
        }
      } catch (error) {
        console.warn(`${SCRIPT_NAME}: アーカイブ情報の取得に失敗:`, error);
        if (generation === apiState.generation) {
          apiState.slug = null;
          apiState.archiveUuid = null;
          apiState.archiveRetryUuid = archive.uuid;
          apiState.archiveRetryAt = Date.now() + 5000;
        }
      }
      return;
    }
    const slug = slugFromLocation();
    if (slug === apiState.slug && !apiState.archive) return;
    disconnectApi();
    clearComments();
    if (!slug) return;
    apiState.slug = slug;
    const generation = apiState.generation;
    try {
      const response = await fetch(
        `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
        { headers: { Accept: "application/json" } },
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const channelJson = await response.json();
      if (generation !== apiState.generation) return;
      const channelId = channelJson.id;
      const chatroomId = channelJson.chatroom?.id;
      if (!channelId || !chatroomId) return;
      await connectChatSocket(channelId, chatroomId, generation);
    } catch (error) {
      console.warn(`${SCRIPT_NAME}: チャンネル情報の取得に失敗:`, error);
      // 次のウォッチドッグで再試行できるよう slug を戻す。
      if (generation === apiState.generation) {
        apiState.slug = null;
      }
    }
  }

  /**
   * アーカイブのコメントを再生位置に合わせて表示する。
   * Kick は時刻指定で過去コメントを引ける（messages?start_time=...）ので、
   * 動画の開始時刻＋再生位置の時刻で少し先まで取得しておき、
   * 再生位置に到達したものから表示する。シークしたら取り直す。
   *
   * @param {string} slug チャンネル slug
   * @param {string} uuid 動画 uuid
   * @param {number} generation 接続開始時の世代番号
   */
  async function startArchive(slug, uuid, generation) {
    // タイムアウトが無いと、応答が返らないときに開始処理が止まったまま
    // リロードまでコメントが表示されない状態になる。
    const channelResponse = await fetch(
      `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
      {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!channelResponse.ok) {
      throw new Error(`HTTP ${channelResponse.status}`);
    }
    const channelJson = await channelResponse.json();
    if (generation !== apiState.generation) return;
    if (!channelJson.id) throw new Error("チャンネルIDが取得できない");

    // 動画の開始時刻は動画一覧から uuid で引く（直近25件まで）。
    const videosResponse = await fetch(
      `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/videos`,
      {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!videosResponse.ok) {
      throw new Error(`HTTP ${videosResponse.status}`);
    }
    const videosJson = await videosResponse.json();
    if (generation !== apiState.generation) return;
    const videoEntry = (Array.isArray(videosJson) ? videosJson : []).find(
      (entry) => entry?.video?.uuid === uuid,
    );
    if (!videoEntry?.start_time) {
      console.warn(`${SCRIPT_NAME}: アーカイブの開始時刻が見つからない:`, uuid);
      return;
    }
    // start_time はタイムゾーンなし表記だが UTC。
    const startEpochMs = Date.parse(
      `${String(videoEntry.start_time).replace(" ", "T")}Z`,
    );
    if (!Number.isFinite(startEpochMs)) {
      console.warn(
        `${SCRIPT_NAME}: アーカイブの開始時刻を解釈できない:`,
        videoEntry.start_time,
      );
      return;
    }

    const archive = {
      uuid,
      channelId: channelJson.id,
      startEpochMs,
      buffer: [], // {offsetSeconds, displayOffsetSeconds, message} の列（時刻順）
      history: [], // 表示済みコメント（後方シークで再利用する）
      // 途中から開いた場合は現在の再生位置から取得を始める。
      fetchedFromOffset: video?.currentTime ?? 0,
      fetchedUntilOffset: video?.currentTime ?? 0,
      lastCurrentTime: video?.currentTime ?? null,
      fetching: false,
      // 取得範囲を取り直すたびに増やす。シーク前に投げた取得の応答が
      // 遅れて返ってきても、取得済み範囲の計算へ混ぜないための世代。
      fetchEpoch: 0,
      timerId: null,
      offsetCounts: new Map(), // 同じ秒のコメント数（表示タイミング分散用）
      nextFetchAt: 0, // 取得失敗時の再試行時刻（連打防止）
    };
    apiState.archive = archive;
    archive.timerId = setInterval(() => {
      tickArchive(archive, generation);
    }, 500);
  }

  /**
   * アーカイブ再生の定期処理。先読みと、再生位置に来たコメントの表示。
   *
   * @param {object} archive アーカイブ状態
   * @param {number} generation 世代番号
   */
  function tickArchive(archive, generation) {
    if (generation !== apiState.generation) return;
    if (!video || !Number.isFinite(video.currentTime)) return;
    const currentTime = video.currentTime;

    // シーク（再生位置の跳び）を検出したら、表示を空にして
    // バッファを取り直す。
    if (
      archive.lastCurrentTime !== null &&
      Math.abs(currentTime - archive.lastCurrentTime) > 3
    ) {
      clearComments();
      // シーク先が取得済み範囲内ならバッファを捨てずに再利用する。
      // 範囲外なら、未来ぶんのバッファは残しつつシーク先から取得し直す。
      archive.buffer = [...archive.history, ...archive.buffer]
        .filter((entry) => entry.displayOffsetSeconds >= currentTime - 2)
        .sort((a, b) => a.displayOffsetSeconds - b.displayOffsetSeconds);
      if (
        currentTime < archive.fetchedFromOffset - 2 ||
        currentTime > archive.fetchedUntilOffset
      ) {
        archive.fetchedFromOffset = currentTime;
        archive.fetchedUntilOffset = currentTime;
        // シーク前に投げた取得の応答を捨てる。捨てないと、古い応答が
        // 取得済み範囲をシーク先より先へ進めてしまい、シーク先付近の
        // コメントが未取得のまま空白になってしばらく表示されない。
        archive.fetchEpoch += 1;
        archive.nextFetchAt = 0;
      }
      archive.history = [];
      apiState.seenMessageIds.clear();
    }

    // 取得位置が再生位置より大きく遅れていたら、現在位置へ跳ばして
    // 自己回復する。開始時に動画要素を掴めていないと取得位置が0秒付近に
    // 残り、シークの跳びも検出できず、古いコメントを捨て続けながら
    // エラー無しで表示されない状態になるため。遅れた分は表示対象外
    // （10秒より古いものは捨てる）なので、跳ばしても失うものはない。
    if (archive.fetchedUntilOffset < currentTime - 30) {
      console.warn(
        `${SCRIPT_NAME}: アーカイブ取得位置を現在位置へ合わせ直した:`,
        {
          currentTime,
          fetchedFromOffset: archive.fetchedFromOffset,
          fetchedUntilOffset: archive.fetchedUntilOffset,
        },
      );
      archive.buffer = [];
      archive.history = [];
      archive.fetchedFromOffset = currentTime;
      archive.fetchedUntilOffset = currentTime;
      archive.fetchEpoch += 1;
      archive.nextFetchAt = 0;
      apiState.seenMessageIds.clear();
    }
    archive.lastCurrentTime = currentTime;

    fetchArchiveAhead(archive, generation, currentTime);

    // 再生位置に到達したコメントを表示する。古すぎるものは捨てる。
    while (archive.buffer.length > 0) {
      const head = archive.buffer[0];
      if (head.displayOffsetSeconds > currentTime + 0.2) break;
      archive.buffer.shift();
      archive.history.push(head);
      if (archive.history.length > 5000) archive.history.shift();
      if (head.offsetSeconds >= currentTime - 10) {
        appendComment(normalizeMessage(head.message), { isArchive: true });
      }
    }
  }

  /**
   * 再生位置の少し先までのコメントを取得してバッファへ入れる。
   * 1回の取得で返るのは数秒ぶんなので、足りるまで繰り返す。
   *
   * @param {object} archive アーカイブ状態
   * @param {number} generation 世代番号
   * @param {number} currentTime 現在の再生位置（秒）
   */
  async function fetchArchiveAhead(archive, generation, currentTime) {
    if (archive.fetching) return;
    if (Date.now() < archive.nextFetchAt) return;
    if (archive.fetchedUntilOffset >= currentTime + 90) return;
    archive.fetching = true;
    const fetchEpoch = archive.fetchEpoch;
    try {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (generation !== apiState.generation) return;
        if (fetchEpoch !== archive.fetchEpoch) return;
        if (archive.fetchedUntilOffset >= currentTime + 90) break;
        const startTimeIso = new Date(
          archive.startEpochMs + archive.fetchedUntilOffset * 1000,
        ).toISOString();
        const response = await fetch(
          `https://kick.com/api/v2/channels/${archive.channelId}/messages` +
            `?start_time=${encodeURIComponent(startTimeIso)}`,
          {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(10000),
          },
        );
        // シークで取得範囲を取り直していたら、この応答は捨てる。
        if (fetchEpoch !== archive.fetchEpoch) return;
        if (!response.ok) {
          console.warn(
            `${SCRIPT_NAME}: アーカイブ取得失敗: HTTP`,
            response.status,
          );
          archive.nextFetchAt = Date.now() + 5000;
          break;
        }
        const responseJson = await response.json();
        if (generation !== apiState.generation) return;
        if (fetchEpoch !== archive.fetchEpoch) return;
        const messages = responseJson?.data?.messages ?? [];
        let lastOffset = null;
        for (const message of messages) {
          const offsetSeconds =
            (Date.parse(message.created_at) - archive.startEpochMs) / 1000;
          if (!Number.isFinite(offsetSeconds)) continue;
          lastOffset = offsetSeconds;
          if (offsetSeconds >= archive.fetchedUntilOffset - 1) {
            // 時刻は秒単位でしか分からないので、同じ秒のコメントは
            // 1秒の中へ少しずつずらして表示する（一斉に出るのを防ぐ）。
            const sameSecondCount =
              archive.offsetCounts.get(offsetSeconds) ?? 0;
            archive.offsetCounts.set(offsetSeconds, sameSecondCount + 1);
            const displayOffsetSeconds =
              offsetSeconds + Math.min(sameSecondCount * 0.15, 0.9);
            archive.buffer.push({ offsetSeconds, displayOffsetSeconds, message });
          }
        }
        archive.buffer.sort(
          (a, b) => a.displayOffsetSeconds - b.displayOffsetSeconds,
        );
        if (lastOffset === null || lastOffset < archive.fetchedUntilOffset + 4.5) {
          // 数秒ぶんの窓を取り切ったので、窓ぶん進める。
          archive.fetchedUntilOffset += 5;
        } else if (lastOffset > archive.fetchedUntilOffset) {
          archive.fetchedUntilOffset = lastOffset;
        } else {
          archive.fetchedUntilOffset += 1;
        }
        // 直近25秒ぶん確保できたら、残りの先読みは間隔を空けて行う。
        if (archive.fetchedUntilOffset >= currentTime + 25) {
          archive.nextFetchAt = Date.now() + 800;
          break;
        }
      }
    } catch (error) {
      // シーク前の取得の失敗で、シーク先の取得まで遅らせない。
      if (fetchEpoch !== archive.fetchEpoch) return;
      console.warn(`${SCRIPT_NAME}: アーカイブ取得失敗:`, error);
      archive.nextFetchAt = Date.now() + 5000;
    } finally {
      archive.fetching = false;
    }
  }

  // ---------------------------------------------------------------------------
  // パネル表示
  // ---------------------------------------------------------------------------

  /**
   * パネルとコメント一覧の要素を作る。
   * 一覧は内側の要素を下寄せにし、新着が下に付いて上へ押し上がる形にする。
   *
   * @returns {HTMLElement} パネル要素
   */
  function createPanel() {
    const panelElement = document.createElement("div");
    panelElement.id = SCRIPT_NAME;
    panelElement.setAttribute("aria-hidden", "true");

    commentList = document.createElement("div");
    commentList.className = `${SCRIPT_NAME}-list`;
    commentInner = document.createElement("div");
    commentInner.className = `${SCRIPT_NAME}-inner`;
    commentList.appendChild(commentInner);
    panelElement.appendChild(commentList);
    return panelElement;
  }

  /**
   * 設定をパネルへ反映する（位置・大きさ・色・不透明度・表示切替）。
   *
   * @param {object} [options] 反映方法の指定
   * @param {boolean} [options.preserveDeletedRows] 削除済みコメント行を
   *   消さずに残す（設定プレビュー中は、キャンセルで戻せるよう消さない）
   */
  function applySettingsToPanel(options = {}) {
    // 設定ダイアログは、プレビュー中のパネルと反対側へ出す。
    const settingsDialog = document.getElementById(`${SCRIPT_NAME}Settings`);
    if (settingsDialog) {
      settingsDialog.style.left = config.side === "right" ? "16px" : "auto";
      settingsDialog.style.right = config.side === "left" ? "16px" : "auto";
    }
    if (!panel) return;
    panel.style.display = config.show ? "" : "none";
    syncPanelGeometry();
    panel.style.backgroundColor = hexColorToRgba(
      config.backgroundColor,
      config.backgroundOpacity,
    );
    panel.style.setProperty(
      "--overlay-text-color",
      hexColorToRgba(config.textColor, config.textOpacity),
    );
    panel.style.setProperty(
      "--overlay-text-opacity",
      String(config.textOpacity / 100),
    );
    panel.style.setProperty("--overlay-link-color", config.linkColor);
    panel.style.setProperty("--overlay-font-size", `${config.fontSize}px`);
    panel.style.setProperty("--overlay-font-weight", config.fontWeight);
    panel.style.setProperty("--overlay-comment-gap", `${config.commentGap}px`);
    panel.classList.toggle(`${SCRIPT_NAME}-hide-name`, config.hideSenderName);
    panel.classList.toggle(`${SCRIPT_NAME}-hide-emote`, config.hideEmote);
    panel.classList.toggle(
      `${SCRIPT_NAME}-deleted-strikethrough`,
      config.deletedCommentMode === "strikethrough",
    );
    if (config.deletedCommentMode === "hide" && !options.preserveDeletedRows) {
      // 取り消し線で残していた削除済みコメントも、非表示へ切り替えたら消す。
      for (const deletedElement of commentInner.querySelectorAll(
        `.${SCRIPT_NAME}-comment.is-deleted`,
      )) {
        deletedElement.remove();
      }
    }
    if (!config.smoothScroll) cancelSmoothScroll();
    scrollListToBottom({ instant: true });
  }

  /**
   * コメント1件分の要素を作る。
   *
   * @param {object} message コメント
   * @returns {HTMLElement} コメント行の要素
   */
  function createCommentElement(message) {
    const commentElement = document.createElement("div");
    commentElement.className = message.isAction
      ? `${SCRIPT_NAME}-comment is-action`
      : `${SCRIPT_NAME}-comment`;
    if (message.id) commentElement.dataset.messageId = message.id;
    if (message.sender.slug) {
      commentElement.dataset.senderSlug = message.sender.slug;
    }

    const senderElement = document.createElement("span");
    senderElement.className = `${SCRIPT_NAME}-sender`;
    senderElement.textContent = message.sender.username;
    senderElement.style.color =
      message.sender.color || defaultNameColor(message.sender.slug);
    commentElement.appendChild(senderElement);

    const bodyElement = document.createElement("span");
    bodyElement.className = `${SCRIPT_NAME}-body`;
    const commentParts =
      buildCommentParts(message.content);
    for (const part of commentParts) {
      if (part.kind === "text") {
        for (const textPart of splitTextWithUrls(part.text)) {
          if (textPart.kind === "url") {
            // パネルはマウス操作を素通しするため、リンクは色だけ付けて
            // クリックはできない（動画の操作を邪魔しないための割り切り）。
            const linkElement = document.createElement("span");
            linkElement.className = `${SCRIPT_NAME}-link`;
            linkElement.textContent = textPart.text;
            bodyElement.appendChild(linkElement);
          } else {
            bodyElement.appendChild(document.createTextNode(textPart.text));
          }
        }
      } else {
        const emoteImageElement = document.createElement("img");
        emoteImageElement.className = `${SCRIPT_NAME}-emote`;
        emoteImageElement.src = part.url;
        emoteImageElement.alt = part.name;
        emoteImageElement.title = part.name;
        emoteImageElement.loading = "lazy";
        // 画像が取れなければ、元の文字のまま出す。
        emoteImageElement.addEventListener("error", () => {
          emoteImageElement.replaceWith(document.createTextNode(part.name));
        });
        bodyElement.appendChild(emoteImageElement);
      }
    }
    commentElement.appendChild(bodyElement);
    return commentElement;
  }

  /**
   * コメントを1件表示する。重複とフィルターに当たるものは出さない。
   *
   * @param {object} message コメント
   * @param {{isArchive: boolean}} [options] アーカイブ再生中かどうか
   *   （連投規制はアーカイブには効かせない）
   */
  function appendComment(message, options = { isArchive: false }) {
    if (!commentInner) return;
    if (message.id) {
      if (apiState.seenMessageIds.has(message.id)) return;
      apiState.seenMessageIds.add(message.id);
      if (apiState.seenMessageIds.size > SEEN_MESSAGE_ID_LIMIT) {
        apiState.seenMessageIds.delete(
          apiState.seenMessageIds.values().next().value,
        );
      }
    }

    // 「非表示にする名前」は Bot 非表示設定とは独立に常時適用する。
    if (isHiddenNameSender(message.sender, config.extraBotNames)) return;
    if (config.hideBotComments && isBotSender(message.sender)) return;
    if (
      config.spamFilterEnabled &&
      !options.isArchive &&
      spamFilter.shouldSuppress(
        message.sender.slug || message.sender.username,
        message.content,
        Date.now(),
      )
    ) {
      return;
    }

    commentInner.appendChild(createCommentElement(message));
    trimCommentRows();
    scrollListToBottom();
  }

  /**
   * システム行（チャットクリア・BAN通知など）を表示する。
   *
   * @param {string} text 文言
   */
  function appendSystemRow(text) {
    if (!commentInner) return;
    const systemRowElement = document.createElement("div");
    systemRowElement.className = `${SCRIPT_NAME}-system`;
    systemRowElement.textContent = text;
    commentInner.appendChild(systemRowElement);
    trimCommentRows();
    scrollListToBottom();
  }

  /**
   * 行数が増えすぎたら古い方から外す。
   */
  function trimCommentRows() {
    while (commentInner.childElementCount > MAX_COMMENT_ROWS) {
      commentInner.firstElementChild.remove();
    }
  }

  /**
   * 表示中のコメントをすべて消す（チャンネル切り替え・シーク時）。
   */
  function clearComments() {
    cancelSmoothScroll();
    if (commentInner) commentInner.textContent = "";
    if (commentList) commentList.scrollTop = 0;
  }

  /**
   * 削除されたコメントへ、設定どおりの扱いを適用する。
   *
   * @param {HTMLElement} commentElement 対象のコメント要素
   */
  function applyDeletedCommentMode(commentElement) {
    if (config.deletedCommentMode === "hide") {
      commentElement.remove();
    } else {
      commentElement.classList.add("is-deleted");
    }
  }

  /**
   * 進行中の滑らかスクロールを止める。
   */
  function cancelSmoothScroll() {
    if (smoothScrollFrameId !== null) {
      cancelAnimationFrame(smoothScrollFrameId);
      smoothScrollFrameId = null;
    }
    smoothScrollLastTimestamp = null;
  }

  /**
   * 滑らかスクロールを1コマ進める。
   * 目標位置は毎コマ計算し直すため、途中で新着が増えても追いかけ続けられる。
   *
   * @param {number} timestamp requestAnimationFrame が渡す時刻（ミリ秒）
   */
  function advanceSmoothScroll(timestamp) {
    if (!commentList) {
      cancelSmoothScroll();
      return;
    }
    const elapsedMilliseconds =
      smoothScrollLastTimestamp === null
        ? 16
        : timestamp - smoothScrollLastTimestamp;
    smoothScrollLastTimestamp = timestamp;

    const targetScrollTop =
      commentList.scrollHeight - commentList.clientHeight;
    const nextScrollTop = calculateSmoothScrollTop(
      commentList.scrollTop,
      targetScrollTop,
      elapsedMilliseconds,
    );
    commentList.scrollTop = nextScrollTop;

    if (Math.abs(targetScrollTop - nextScrollTop) <= 0.5) {
      cancelSmoothScroll();
      return;
    }
    smoothScrollFrameId = requestAnimationFrame(advanceSmoothScroll);
  }

  /**
   * コメント一覧を最下部へスクロールする。
   *
   * @param {{instant: boolean}} [options] instant が true なら設定によらず
   *   一気に合わせる（設定変更直後など）
   */
  function scrollListToBottom(options = { instant: false }) {
    if (!commentList) return;
    if (!config.smoothScroll || options.instant) {
      cancelSmoothScroll();
      commentList.scrollTop = commentList.scrollHeight;
      return;
    }
    const targetScrollTop =
      commentList.scrollHeight - commentList.clientHeight;
    const distanceFromBottom = targetScrollTop - commentList.scrollTop;
    if (distanceFromBottom <= 0.5) {
      cancelSmoothScroll();
      commentList.scrollTop = targetScrollTop;
      return;
    }
    if (distanceFromBottom > commentList.clientHeight) {
      // 1画面より遠いときは、途中を全部流さず1画面手前まで飛んでから寄せる。
      commentList.scrollTop = targetScrollTop - commentList.clientHeight;
    }
    if (smoothScrollFrameId === null) {
      smoothScrollLastTimestamp = null;
      smoothScrollFrameId = requestAnimationFrame(advanceSmoothScroll);
    }
  }

  /**
   * パネルと設定ダイアログのスタイルを入れる。
   */
  function addStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${SCRIPT_NAME} {
        pointer-events: none;
        position: absolute;
        z-index: 99999;
        box-sizing: border-box;
        border-radius: 8px;
        overflow: hidden;
        font-family: Inter, "Segoe UI", "Hiragino Kaku Gothic ProN",
          Meiryo, sans-serif;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-list {
        height: 100%;
        overflow-y: auto;
        scrollbar-width: none;
        padding: 10px 12px;
        box-sizing: border-box;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-list::-webkit-scrollbar {
        display: none;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-inner {
        min-height: 100%;
        display: flex;
        flex-direction: column;
        justify-content: flex-end;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-comment {
        margin-bottom: var(--overlay-comment-gap);
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-sender {
        display: block;
        font-size: calc(var(--overlay-font-size) * 0.72);
        font-weight: bold;
        margin-bottom: 1px;
        opacity: var(--overlay-text-opacity);
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-hide-name .${SCRIPT_NAME}-sender {
        display: none;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-body {
        font-size: var(--overlay-font-size);
        font-weight: var(--overlay-font-weight);
        color: var(--overlay-text-color);
        white-space: pre-wrap;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-link {
        color: var(--overlay-link-color);
        text-decoration: underline;
        word-break: break-all;
      }
      #${SCRIPT_NAME} img.${SCRIPT_NAME}-emote {
        /* サイト側の全体CSSで img が block になっている場合の打ち消し。
           block のままだとスタンプ1個ごとに改行されてしまう。 */
        display: inline-block;
        width: auto;
        height: 1.35em;
        vertical-align: -0.3em;
        margin: 0 1px;
        opacity: var(--overlay-text-opacity);
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-hide-emote img.${SCRIPT_NAME}-emote {
        display: none;
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-deleted-strikethrough
        .${SCRIPT_NAME}-comment.is-deleted {
        opacity: 0.55;
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-deleted-strikethrough
        .${SCRIPT_NAME}-comment.is-deleted .${SCRIPT_NAME}-sender,
      #${SCRIPT_NAME}.${SCRIPT_NAME}-deleted-strikethrough
        .${SCRIPT_NAME}-comment.is-deleted .${SCRIPT_NAME}-body {
        text-decoration: line-through;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-comment.is-action .${SCRIPT_NAME}-body {
        font-style: italic;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-system {
        margin-bottom: var(--overlay-comment-gap);
        font-size: calc(var(--overlay-font-size) * 0.8);
        color: #aaaaaa;
        opacity: var(--overlay-text-opacity);
      }
      /* Kickコメントスクロール（API版）の設定パネルと同じ見た目にそろえる。 */
      dialog#${SCRIPT_NAME}Settings {
        position: fixed;
        top: 64px;
        margin: 0;
        color: #e8ecef;
        background: #1f2428;
        border: 1px solid #3a4249;
        border-radius: 10px;
        padding: 14px 16px;
        width: min(92vw, 320px);
        max-height: calc(100vh - 80px);
        overflow-y: auto;
        font: 13px/1.5 sans-serif;
        box-shadow: 0 8px 28px rgba(0, 0, 0, .5);
      }
      /* 設定のプレビューが見えるよう、背景は薄く暗くするだけにする。 */
      dialog#${SCRIPT_NAME}Settings::backdrop { background: rgba(0, 0, 0, .25); }
      #${SCRIPT_NAME}Settings form { display: grid; gap: 6px; }
      #${SCRIPT_NAME}Settings h2 {
        font-size: 14px;
        font-weight: bold;
        margin: 0 0 4px;
      }
      /* ラベルと入力欄を横並びにして、縦の長さを抑える。 */
      #${SCRIPT_NAME}Settings label {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        min-height: 26px;
      }
      #${SCRIPT_NAME}Settings input, #${SCRIPT_NAME}Settings select {
        box-sizing: border-box;
        width: 110px;
        flex: none;
        font: inherit;
        background: #12161a;
        color: #e8ecef;
        border: 1px solid #3a4249;
        border-radius: 6px;
        padding: 4px 6px;
        text-align: right;
      }
      #${SCRIPT_NAME}Settings input[type="text"] {
        width: 160px;
        text-align: left;
      }
      #${SCRIPT_NAME}Settings input[type="color"] {
        width: 64px;
        height: 26px;
        padding: 2px;
      }
      #${SCRIPT_NAME}Settings input[type="checkbox"] {
        width: 16px;
        height: 16px;
        margin: 0;
        padding: 0;
      }
      #${SCRIPT_NAME}Settings .${SCRIPT_NAME}-buttons {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 10px;
      }
      #${SCRIPT_NAME}Settings .${SCRIPT_NAME}-buttons button {
        background: #2c343b;
        color: #e8ecef;
        border: 1px solid #3a4249;
        border-radius: 6px;
        padding: 5px 10px;
        font: inherit;
        cursor: pointer;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }


  // ---------------------------------------------------------------------------
  // プレイヤーへの取り付けとページ監視
  // ---------------------------------------------------------------------------

  /**
   * 動画要素が実際に見える状態かどうかを判定する。
   * Kick のプレイヤーには、透明なオーバーレイ層（opacity: 0）の中にも
   * 動画要素が置かれている。ウィンドウ幅によってはそちらが本命より
   * 大きくなるため、面積だけで選ぶと透明な層にパネルを付けてしまい、
   * コメントが描かれていても見えなくなる（2026-12-18 実測）。
   * 祖先までたどって、非表示・透明な層の中の動画を除外する。
   *
   * @param {HTMLVideoElement} videoElement 動画要素
   * @returns {boolean} 見える状態なら true
   */
  function isVideoVisible(videoElement) {
    let element = videoElement;
    while (element && element !== document.body) {
      const style = getComputedStyle(element);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number.parseFloat(style.opacity) === 0
      ) {
        return false;
      }
      element = element.parentElement;
    }
    return true;
  }

  /**
   * メインの動画要素を探す。
   * ページには小さいプレビュー動画や透明オーバーレイ内の動画も混ざるので、
   * 見えている動画だけを候補にし、本命の id（video-player）を優先する。
   * id が無い場合は、映像データを持っている（readyState >= 2）ものを優先し、
   * その中で表示面積が最大のものを本命とする。
   *
   * @returns {HTMLVideoElement|null} メインの動画要素
   */
  function findMainVideo() {
    const candidates = [];
    for (const candidate of document.querySelectorAll("video")) {
      if (candidate.clientWidth < 200) continue;
      if (!isVideoVisible(candidate)) continue;
      candidates.push(candidate);
    }
    if (candidates.length === 0) return null;

    const byAreaDescending = (first, second) =>
      second.clientWidth * second.clientHeight -
      first.clientWidth * first.clientHeight;

    const namedPlayer = candidates
      .filter((candidate) => candidate.id === "video-player")
      .sort(byAreaDescending);
    if (namedPlayer.length > 0) return namedPlayer[0];

    const withVideoData = candidates
      .filter((candidate) => candidate.readyState >= 2)
      .sort(byAreaDescending);
    if (withVideoData.length > 0) return withVideoData[0];

    return candidates.sort(byAreaDescending)[0];
  }

  /**
   * パネルの位置・大きさを動画に合わせる。
   * パネルは動画の親要素へ絶対配置するので、動画の表示位置
   * （offsetLeft / offsetTop）を基準に左端・右端を決める。
   */
  function syncPanelGeometry() {
    if (!panel || !video) return;
    const videoWidth = video.clientWidth;
    const videoHeight = video.clientHeight;
    if (videoWidth <= 0 || videoHeight <= 0) return;
    const margin = config.panelMargin;
    const panelWidth = Math.min(
      config.panelWidth,
      Math.max(0, videoWidth - margin * 2),
    );
    const panelHeight = Math.max(
      0,
      ((videoHeight - margin * 2) * config.panelHeightPercent) / 100,
    );
    panel.style.width = `${panelWidth}px`;
    panel.style.height = `${panelHeight}px`;
    panel.style.top = `${video.offsetTop + videoHeight - margin - panelHeight}px`;
    panel.style.left =
      config.side === "left"
        ? `${video.offsetLeft + margin}px`
        : `${video.offsetLeft + videoWidth - margin - panelWidth}px`;
  }

  /**
   * 動画要素の大きさ変化を ResizeObserver で追う。
   *
   * @param {HTMLVideoElement} videoElement 動画要素
   */
  function watchVideoResize(videoElement) {
    if (resizeObserver && resizeObservedVideo === videoElement) return;
    resizeObserver?.disconnect();
    resizeObserver = new ResizeObserver(() => syncPanelGeometry());
    resizeObservedVideo = videoElement;
    resizeObserver.observe(videoElement);
  }

  /**
   * パネルを動画の親要素へ差し込み、動画に重ねる。
   *
   * @param {HTMLVideoElement} videoElement 動画要素
   */
  function attachPanelToVideo(videoElement) {
    const parent = videoElement.parentElement;
    if (!parent) return;
    if (!panel) panel = createPanel();
    if (panel.parentElement !== parent) parent.appendChild(panel);
    video = videoElement;
    applySettingsToPanel();
    watchVideoResize(videoElement);
  }

  /**
   * 表示の切替（Tampermonkey メニューから）。
   */
  function togglePanel() {
    config = { ...config, show: !config.show };
    saveSettings();
    applySettingsToPanel();
  }

  /**
   * プレイヤーが見つからなければ探し、パネルが外れていれば付け直す。
   */
  function ensureOverlay() {
    const mainVideo = findMainVideo();
    if (!mainVideo) return;
    if (mainVideo !== video || !panel?.isConnected) {
      attachPanelToVideo(mainVideo);
    } else {
      syncPanelGeometry();
    }
  }

  /**
   * 1秒ごとにページの状態を確認する。
   * - URL が変わっていたら（SPA 遷移）表示を空にして付け直す
   * - プレイヤーが作り直されていたら付け直す
   * - URL のチャンネルへ API 接続する（切り替わったら接続し直す）
   */
  function runWatchdog() {
    if (location.href !== currentUrl) {
      currentUrl = location.href;
      clearComments();
      video = null;
    }
    ensureOverlay();
    ensureApiConnection();
  }

  // ---------------------------------------------------------------------------
  // 設定ダイアログ
  // ---------------------------------------------------------------------------

  /**
   * 設定フォームの入力値を設定として読み取る。
   *
   * @param {HTMLFormElement} form 設定フォーム
   * @param {Array} fields 設定項目の定義一覧
   * @returns {object} そろえた設定
   */
  function readFormSettings(form, fields) {
    const values = Object.fromEntries(new FormData(form));
    for (const [name, , type] of fields) {
      if (type === "checkbox") values[name] = form.elements[name].checked;
    }
    return normalizeSettings(values);
  }

  /**
   * 設定フォームの入力欄へ設定値を書き込む。
   *
   * @param {HTMLFormElement} form 設定フォーム
   * @param {Array} fields 設定項目の定義一覧
   * @param {object} settings 書き込む設定
   */
  function fillFormSettings(form, fields, settings) {
    for (const [name, , type] of fields) {
      const input = form.elements[name];
      if (type === "checkbox") input.checked = settings[name];
      else input.value = settings[name];
    }
  }

  /**
   * 設定ダイアログを開く。
   * 入力を変えるたびにパネルへ即時プレビューし、「保存」で確定する。
   * キャンセルや Esc で閉じたら、開く前の設定へ戻す。
   */
  function openSettings() {
    const openDialog = document.getElementById(`${SCRIPT_NAME}Settings`);
    if (openDialog) {
      openDialog.showModal?.();
      return;
    }
    const dialog = document.createElement("dialog");
    dialog.id = `${SCRIPT_NAME}Settings`;
    const form = document.createElement("form");
    form.noValidate = true;
    const heading = document.createElement("h2");
    heading.textContent = "コメントオーバーレイ設定";
    heading.style.margin = "0 0 4px";
    form.appendChild(heading);

    const fields = [
      ["show", "コメントを表示する", "checkbox"],
      [
        "side",
        "表示位置",
        "select",
        {
          options: [
            ["left", "左寄せ"],
            ["right", "右寄せ"],
          ],
        },
      ],
      [
        "panelWidth",
        "パネルの幅（px）",
        "number",
        { min: 160, max: 1600, step: 10 },
      ],
      [
        "panelHeightPercent",
        "パネルの高さ（％）",
        "number",
        { min: 20, max: 100, step: 5 },
      ],
      [
        "panelMargin",
        "端からの余白（px）",
        "number",
        { min: 0, max: 200, step: 1 },
      ],
      ["hideSenderName", "名前非表示", "checkbox"],
      ["hideEmote", "エモート非表示", "checkbox"],
      ["spamFilterEnabled", "連投荒らし規制", "checkbox"],
      ["showModerationMessages", "BAN・タイムアウト通知", "checkbox"],
      ["hideBotComments", "Botのコメントを非表示", "checkbox"],
      [
        "extraBotNames",
        "非表示にする名前",
        "text",
        { maxLength: 500, placeholder: "名前をカンマ区切りで" },
      ],
      [
        "deletedCommentMode",
        "削除されたコメント",
        "select",
        {
          options: [
            ["hide", "非表示"],
            ["show", "そのまま表示"],
            ["strikethrough", "取り消し線で表示"],
          ],
        },
      ],
      ["textColor", "文字色", "color"],
      ["backgroundColor", "背景色", "color"],
      ["linkColor", "リンク色", "color"],
      [
        "backgroundOpacity",
        "背景の不透明度（％）",
        "number",
        { min: 0, max: 100, step: 5 },
      ],
      [
        "textOpacity",
        "文字の不透明度（％）",
        "number",
        { min: 0, max: 100, step: 5 },
      ],
      [
        "fontWeight",
        "太さ",
        "select",
        {
          options: [
            ["normal", "標準"],
            ["bold", "ボールド"],
          ],
        },
      ],
      ["fontSize", "文字サイズ（px）", "number", { min: 10, max: 48, step: 1 }],
      [
        "commentGap",
        "コメントの間隔（px）",
        "number",
        { min: 0, max: 60, step: 1 },
      ],
      ["smoothScroll", "滑らかスクロール", "checkbox"],
    ];
    fields.forEach(([name, label, type, attributes]) =>
      form.appendChild(makeField(name, label, type, attributes)),
    );

    // プレビュー前の設定。保存せずに閉じたらここへ戻す。
    const settingsBeforePreview = { ...config };
    let settingsCommitted = false;
    const previewSettings = () => {
      config = readFormSettings(form, fields);
      applySettingsToPanel({ preserveDeletedRows: true });
    };
    form.addEventListener("input", previewSettings);
    form.addEventListener("change", previewSettings);

    const buttons = document.createElement("div");
    buttons.className = `${SCRIPT_NAME}-buttons`;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "キャンセル";
    cancel.addEventListener("click", () => dialog.close());
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "保存";
    const reset = document.createElement("button");
    reset.type = "button";
    reset.textContent = "デフォルトに戻す";
    reset.addEventListener("click", () => {
      // 初期値もプレビューとして出し、保存するまでは確定しない。
      fillFormSettings(form, fields, DEFAULT_SETTINGS);
      previewSettings();
    });
    buttons.append(reset, cancel, save);
    form.appendChild(buttons);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      config = readFormSettings(form, fields);
      settingsCommitted = true;
      saveSettings();
      applySettingsToPanel();
      dialog.close();
    });
    dialog.addEventListener("close", () => {
      if (!settingsCommitted) {
        config = settingsBeforePreview;
        applySettingsToPanel();
      }
      dialog.remove();
    });
    dialog.appendChild(form);
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  /**
   * 設定フォームの入力欄を1つ作る。
   *
   * @param {string} name 設定名
   * @param {string} labelText 表示ラベル
   * @param {string} type 入力の種類
   * @param {object} [attributes] 追加属性（select の options を含む）
   * @returns {HTMLElement} ラベル要素
   */
  function makeField(name, labelText, type, attributes = {}) {
    const label = document.createElement("label");
    const text = document.createElement("span");
    text.textContent = labelText;
    const { options = [], ...inputAttributes } = attributes;
    const input = document.createElement(
      type === "select" ? "select" : "input",
    );
    input.name = name;
    if (type !== "select") input.type = type;
    Object.assign(input, inputAttributes);
    if (type === "select") {
      options.forEach(([value, optionLabel]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = optionLabel;
        input.appendChild(option);
      });
    }
    if (type === "checkbox") input.checked = config[name];
    else input.value = config[name];
    label.append(text, input);
    return label;
  }

  // ---------------------------------------------------------------------------
  // 起動
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // 起動
  // ---------------------------------------------------------------------------

  addStyle();
  if (typeof GM_registerMenuCommand === "function") {
    GM_registerMenuCommand("コメントオーバーレイ設定", openSettings);
    GM_registerMenuCommand(
      "コメントオーバーレイを表示・非表示",
      togglePanel,
    );
  }
  ensureOverlay();
  ensureApiConnection();
  setInterval(runWatchdog, 1000);
})();
