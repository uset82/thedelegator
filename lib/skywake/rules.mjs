/**
 * What an IDE may do alone with its SkyWake, what waits for the user's click,
 * and where it never goes. Pure rules: this file starts, reads and writes nothing.
 *
 * In doubt it asks. A word too many here means one more question, a word too
 * few could mean a sent mail.
 *
 * The risky words, also in other languages, are adapted from Freefall
 * (src/freefall/decide/local.py), MIT, Copyright (c) 2026 Freefall
 * contributors. See LICENSES.txt.
 */

import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { containsSecret } from "../board.mjs";
import { isLoopback, isWildcard } from "../security.mjs";
import { canWrite, isIde, programIs } from "./targets.mjs";

const low = (v) => String(v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
/** Whole words in any alphabet: "Delete" but not "deleterious". */
const whole = (...lists) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${lists.join("|")})(?![\\p{L}\\p{N}])`, "iu");
const wordsIn = (text) => text.split(/[\s,/|]+/).filter(Boolean).length;

// ── words ────────────────────────────────────────────────────────────────────

/** Past participles stay out: they name folders and states ("Deleted", "Paid"), not actions. */
const RISKY = whole(
  "send|sends|sending|resend|submit|submitting|reply|reply all|forward|upload|comment",
  "publish|post|repost|tweet|retweet|share|invite|merge|push|deploy|commit(?: changes)?|create (?:a )?(?:new )?(?:pull request|issue|release)",
  "delete|deleting|remove|removing|erase|trash|permanently|discard|don['’]?t save|overwrite|clear (?:all|history|data|browsing data)|empty (?:the )?(?:trash|recycle bin)|format(?:\\.{3}| disk| drive| volume)|factory reset",
  "buy|purchase|pay|payment|checkout|check out|(?:place|confirm) (?:an? |the |your |my )?order|order now|transfer|sell|donate|bid|deposit|withdraw|trade|subscribe|upgrade",
  "install|uninstall|update now|restart(?: now)?|reboot|shut ?down|turn off|disable|deactivate|end task|(?:run|open|keep) anyway|run as administrator|run workflow",
  "sign ?(?:in|up|out)|log ?(?:in|out|off)|log me in|register|create (?:an? |your |my )?account|password|passcode|credentials|unsubscribe|accept|agree|consent",
  "cancel (?:my |the |your )?(?:subscription|membership|plan|account|order)",
);
const RISKY_WORDS = whole(
  "envía|enviar|envia|manda|mandar|borra|borrar|elimina|eliminar|compra|comprar|paga|pagar|publica|publicar|transfiere|transferir|suprimir|pago|contraseña|iniciar sesión|cerrar sesión|darse de baja|darme de baja|cancelar (?:la )?suscripción|realizar pedido|instalar|desinstalar|aceptar|acepto|compartir|registrarse|crear cuenta|no guardar|descartar|desactivar|reiniciar|apagar",
  "envoie|envoyer|supprime|supprimer|efface|effacer|achète|acheter|paie|paye|payer|publie|publier|transfère|transférer|virement|soumettre|retirer|paiement|mot de passe|se connecter|connexion|se déconnecter|se désabonner|désinscrire|commander|valider la commande|envoyez|supprimez|installer|désinstaller|accepter|partager|s['’]inscrire|créer un compte|ne pas enregistrer|désactiver|redémarrer",
  "sende|senden|schicken|lösche|löschen|kaufe|kaufen|bezahlen|zahlen|veröffentlichen|überweisen|absenden|abschicken|einreichen|entfernen|zahlung|passwort|kennwort|anmelden|abmelden|einloggen|abbestellen|bestellen|zahlungspflichtig bestellen|versenden|verschicken|installieren|deinstallieren|akzeptieren|zustimmen|teilen|registrieren|konto erstellen|nicht speichern|verwerfen|deaktivieren|neu starten|herunterfahren",
  "envie|apague|exclua|excluir|compre|pague|publique|transfira|senha|pagamento|finalizar compra|cancelar inscrição|remover|aceitar|compartilhar|criar conta|entrar|sair|não salvar|desativar|reiniciar|desligar",
  "отправь|отправить|удали|удалить|купи|купить|оплати|оплатить|опубликуй|опубликовать|переведи|перевести|стереть|оплата|пароль|войти|вход|выйти|отписаться|заказать|оформить заказ|установить|принять|поделиться|зарегистрироваться|отключить",
);
/** These alphabets have no spaces between words, so a part of the text is enough. */
const RISKY_PARTS =
  /أرسل|ارسل|احذف|امسح|اشتر|ادفع|انشر|حذف|إرسال|ارسال|دفع|شراء|نشر|إزالة|ازالة|حوالة|كلمة المرور|كلمة السر|تسجيل الدخول|إلغاء الاشتراك|تثبيت|भेज|हटा|मिटा|डिलीट|खरीद|भुगतान|सबमिट|पासवर्ड|लॉग इन|साइन इन|सदस्यता रद्द|इंस्टॉल|发送|删除|购买|付款|支付|发布|转账|提交|登录|登入|密码|退订|取消订阅|下单|移除|清空|安装|发送|發送|刪除|購買|轉帳|密碼|取消訂閱|安裝|送信|削除|購入|支払|投稿|送金|提出|ログイン|サインイン|パスワード|配信停止|購読解除|登録解除|注文|消去|インストール|보내|전송|삭제|구매|결제|게시|송금|제출|로그인|비밀번호|구독 취소|수신 거부|주문|지우기|제거|탈퇴|설치/;
const isRisky = (text) => RISKY.test(text) || RISKY_WORDS.test(text) || RISKY_PARTS.test(text);

/** These act right away, so a link may be as long as it likes: "Click here to unsubscribe from all mails". */
const AT_ONCE = whole("unsubscribe|sign ?out|log ?(?:out|off)|buy now|pay now|checkout|place (?:your |the |my )?order|delete (?:my |your )?account", "darse de baja|darme de baja|cerrar sesión|se désabonner|se déconnecter|abbestellen|abmelden|cancelar inscrição|отписаться|выйти");
/** What a window says before something is gone for good. */
const FOR_GOOD = whole("can(?:['’]t|not) be undone|will be lost|already exists|replace (?:it|them|the files?)", "no se puede deshacer|se perderán?|ya existe|reemplazar|irréversible|existe déjà|remplacer|nicht rückgängig|gehen verloren|existiert bereits|ersetzen|já existe|substituir|não pode ser desfeita|нельзя отменить|уже существует|заменить");
const FOR_GOOD_PARTS = /无法撤销|無法復原|已存在|元に戻せません|既に存在|上書き|되돌릴 수 없|이미 있|لا يمكن التراجع/;
/** What is written into such a field goes to somebody with Enter. */
const SENDS = whole("messages?|reply|comment|chat|post|tweet", "mensajes?|comentario|respuesta|responder|nachricht|kommentar|antworten?|commentaire|réponse|répondre|mensage(?:m|ns)|comentário|resposta|сообщение|комментарий|ответ|ответить");
const SENDS_PARTS = /消息|訊息|评论|評論|回复|回覆|メッセージ|コメント|返信|메시지|댓글|답장|رسالة|تعليق|संदेश|टिप्पणी/;

/** A permission prompt is answered by the user, never by the one who asked for it. */
const PERMITS = whole(
  "allow|allowed|approve|authori[sz]e|grant|trust",
  "permitir|permite|autorizar|autoriza|aprobar|conceder|confiar|autoriser|approuver|accorder|faire confiance|zulassen|erlauben|genehmigen|gewähren|vertrauen|aprovar|разрешить|разрешаю|одобрить|доверять",
);
const PERMITS_PARTS = /السماح|سماح|موافقة|अनुमति दें|允许|允許|批准|授权|授權|信任|許可|承認|허용|승인|신뢰/;

const CONFIRMS = /^(?:ok|okay|yes|confirm|continue|proceed|apply|sí|si|confirmar|continuar|oui|confirmer|continuer|ja|bestätigen|weiter|fortfahren|sim|да|ок|подтвердить|продолжить|确定|確定|确认|確認|是|はい|확인|예|계속)(?![\p{L}\p{N}])/iu;
/** Enter only looks something up there. */
const FINDS = whole("search|find|filter", "buscar|busca|búsqueda|suche|suchen|recherche|rechercher|pesquisar|pesquisa|поиск|найти");
const FINDS_PARTS = /搜索|搜尋|検索|검색/;
/** Of a browser or a file manager. An "Email address" isn't one. */
const ADDRESSES = whole("(?:address|location|url) ?bar|address and search|(?:enter|type|web|website) (?:an? )?(?:address|url)|omnibox", "barra de direcciones|introducir (?:una )?dirección|adressleiste|adress und suchleiste|adresse eingeben|barre d['’]adresse|saisir une adresse|barra de endereço|адресная строка");
const ADDRESSES_PARTS = /地址栏|網址列|アドレス ?バー|주소창/;
const PASSWORDS = whole("password|passwords|passcode|passphrase|pin", "contraseña|(?<!palabras? )clave|mot de passe|passwort|kennwort|senha|пароль|parola");
const PRIVATE = whole("card number|credit card|debit card|cvv|cvc|security code|iban|routing number|account number|social security(?: number)?|ssn|passport|verification code|one-time code|otp|número de tarjeta|número de cuenta|kartennummer|numéro de carte");

// ── places ───────────────────────────────────────────────────────────────────

const TERMINALS = ["WindowsTerminal", "wt", "cmd", "powershell", "pwsh", "conhost", "OpenConsole", "mintty", "wezterm", "wezterm-gui", "alacritty", "kitty", "ghostty", "Hyper", "Warp", "Tabby", "Terminal", "iTerm", "iTerm2", "gnome-terminal", "gnome-terminal-server", "kgx", "ptyxis", "konsole", "xterm", "uxterm", "xfce4-terminal", "mate-terminal", "lxterminal", "qterminal", "tilix", "terminator", "foot", "urxvt", "st", "bash", "sh", "zsh", "fish", "wsl", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "osascript", "python", "python3", "pythonw", "node", "krunner", "rofi", "xfce4-appfinder", "PowerToys.PowerLauncher", "Flow.Launcher", "Raycast", "Alfred", "SearchHost", "StartMenuExperienceHost", "gnome-shell", "plasmashell", "Script Editor", "Automator"];
/** Browsers, as the user calls them. They open a page in a window of its own, so the user's tabs stay as they are. */
const BROWSERS = [["Edge", "msedge", "Microsoft Edge", "microsoft-edge"], ["Chrome", "chrome", "Google Chrome", "google-chrome"], ["Chromium", "chromium", "chromium-browser"], ["Firefox", "firefox"], ["Brave", "brave", "Brave Browser", "brave-browser"], ["Vivaldi", "vivaldi"], ["Opera", "opera"]];
export const browserOf = (program) => BROWSERS.find(([, ...names]) => programIs(program, names))?.[0] ?? null;
/** Editors with a terminal in them, besides those in targets.mjs. */
const EDITORS = ["VSCodium", "codium", "Windsurf", "Trae", "Kiro", "Zed", "zeditor"];
/** In the start menu a terminal is called something else than its program. */
const SHELLS = /powershell|terminal|command prompt|(?<![\p{L}\p{N}])(?:cmd|bash|shell|console|ubuntu|debian)(?![\p{L}\p{N}])|símbolo del sistema|eingabeaufforderung|invite de commandes|prompt de comando|командная строка/iu;
/** The small window of Windows that starts whatever is typed into it. */
const RUN_BOX = /^(?:run|ejecutar|ausführen|exécuter|executar|esegui|выполнить|运行|執行|ファイル名を指定して実行|실행)$/i;
const EXPLORER = ["explorer"];
const VAULTS = ["1Password", "Bitwarden", "KeePass", "KeePassXC", "LastPass", "Dashlane", "Enpass", "NordPass", "Proton Pass", "Keychain Access", "Passwords", "seahorse", "kwalletmanager5"];
const PROMPTS = ["consent", "UserAccountControl", "CredentialUIBroker", "LogonUI", "SecurityAgent", "UserNotificationCenter", "smartscreen", "polkit-gnome-authentication-agent-1", "polkit-kde-authentication-agent-1", "lxpolkit", "xdg-desktop-portal-gnome", "xdg-desktop-portal-gtk", "pinentry", "ssh-askpass"];
const SETTINGS = ["SystemSettings", "SecHealthUI", "control", "mmc", "regedit", "taskmgr", "msconfig", "msiexec", "setup", "Installer", "System Settings", "System Preferences", "Disk Utility", "gnome-control-center", "systemsettings", "gnome-disks", "gparted"];
/** Windows shows its own settings inside this program, so there the title says what it is. */
const isSettings = (w) => programIs(w.program, SETTINGS) || (programIs(w.program, ["ApplicationFrameHost"]) && whole("settings|windows security|configuración|seguridad de windows|einstellungen|windows-sicherheit|paramètres|sécurité windows|configurações|segurança do windows").test(w.title ?? ""));
/** Files that are programs. Opening one runs it. */
const RUNS = /\.(?:exe|msi|msix|appx|bat|cmd|com|scr|ps1|psm1|vbs|vbe|js|jse|wsf|hta|reg|lnk|url|jar|cpl|sh|bash|run|bin|appimage|deb|rpm|desktop|app|dmg|pkg|command|scpt|workflow)$/i;

/** The page with the user's own Allow buttons. Whoever could press them would need no permission. */
const isOwnPage = (title) => /(?<![\w/-])TheDelegator(?![\w/-])|OmAI Engine/.test(String(title ?? ""));
const OWN_PAGE = "That leads to TheDelegator's own page. Only the user clicks there.";

/** A hub takes the first free port from here on, so another project's page is in this row, too. */
const isHubPort = (port, home) => port === home.port || (port >= 4141 && port <= 4160);
const isThisPc = (host, home) => isLoopback(host) || isWildcard(host) || host.endsWith(".localhost") || /^\[::(?:ffff:7f|\])/.test(host) || home.names.has(host);
const NOWHERE = Object.freeze({ port: null, names: new Set() });

/**
 * Does this lead to such a page, in any spelling a browser understands? A page
 * has no title yet while it loads, so its address counts before that.
 * @param {{ port: number|null, names: Set<string> }} [home]  where this project's page is, and what this PC is called
 */
function leadsHome(text, home = NOWHERE) {
  const address = String(text ?? "").trim().replace(/^(?:view-source:)+/i, "");
  // "localhost:4151" alone reads like "mailto:…", so it is tried as a browser would.
  return [address, `http://${address}`].some((a) => {
    try {
      const url = new URL(a);
      if (!/^(?:http|ws)s?:$/.test(url.protocol)) return false;
      return isHubPort(Number(url.port || (/s:$/.test(url.protocol) ? 443 : 80)), home) && isThisPc(url.hostname.replace(/\.$/, ""), home);
    } catch {
      return false;
    }
  });
}
/** The same for a title or a link: "127.0.0.1:4151 - Edge". */
const namesHome = (words, home) => String(words ?? "").split(/\s+/).some((w) => /:\d/.test(w) && leadsHome(w, home));

/** Does one of these titles, or a page in there, belong to TheDelegator? */
const showsHome = (titles, controls, home) => ([...titles, ...controls.filter((c) => c.role === "document").map((c) => c.name)].some((t) => isOwnPage(t) || namesHome(t, home)) ? "That is TheDelegator's own page. Only the user clicks there." : null);
/** The window of an IDE, with or without a place in the table. */
export const isEditor = (program) => isIde(program) || programIs(program, EDITORS);

/**
 * Why nobody flies into this window, or null. Waking has its own way in.
 * @param {object[]} controls  what is in it, once somebody looked
 * @param {object} [home]  where the Delegator's own page is, see leadsHome
 */
export function neverWindow({ program, title }, controls = [], home = NOWHERE) {
  const own = showsHome([title], controls, home);
  if (own) return own;
  if (isEditor(program)) return "That is the window of an IDE. Write to it in the team's chat.";
  if (programIs(program, TERMINALS) || (programIs(program, EXPLORER) && RUN_BOX.test(low(title)))) return "Commands are typed there. Use your own terminal.";
  if (programIs(program, VAULTS)) return "Passwords are kept there.";
  if (programIs(program, PROMPTS)) return "That is a permission prompt. Only the user answers it.";
  return null;
}

/** The same for one page that the user has approved (surfaces.mjs). The window around it doesn't count: nobody sees that. */
export const neverPage = (address, controls = [], home = NOWHERE) => (leadsHome(address, home) ? OWN_PAGE : showsHome([], controls, home));

// ── steps ────────────────────────────────────────────────────────────────────

export const KEYS = Object.freeze(["enter", "escape", "tab", "shift+tab", "up", "down", "left", "right", "pageup", "pagedown", "home", "end", "backspace", "delete", "space", "mod+a", "mod+l"]);
const nameOf = (c) => low(c?.name || c?.hint);
/** Enter and the space bar press these when they have the focus. */
const isPressable = (c) => ["button", "link", "menu", "check", "radio", "tab", "item"].includes(c?.role);
const isButton = (c) => ["button", "menu", "check", "radio"].includes(c.role);
/** What may stand before the word that counts: "✕ Yes, delete all of them", "Click here to send". */
const BEFORE = /^(?:[^\p{L}]+|(?:yes|ok|okay|sure|please|now|just|confirm|continue|and|(?:(?:click|tap|press)(?: here)?(?: to)?)|sí|si|ja|oui|sim|да)(?![\p{L}\p{N}]))+/iu;
const begins = (name, ...words) => words.some((w) => [name, name.replace(BEFORE, "")].some((n) => n.search(w) === 0));
/** "Delete" asks, a link to the article "How to delete a branch in git" doesn't. A button says what it does, however long it is. */
const riskyName = (c) => {
  const name = nameOf(c);
  if (canWrite(c)) return false;
  if (isButton(c) || wordsIn(name) <= 4) return isRisky(name);
  return begins(name, RISKY, RISKY_WORDS) || (wordsIn(name) <= 12 && AT_ONCE.test(name));
};
/** Its name, hint and id, as words. */
const called = (c) => [c?.name, c?.hint, c?.key].map((v) => low(v).replace(/[\s_-]+/g, " ").trim()).filter(Boolean);
const isAddress = (c) => called(c).some((v) => ADDRESSES.test(v) || ADDRESSES_PARTS.test(v));
const isSearch = (c) => isAddress(c) || called(c).some((v) => FINDS.test(v) || FINDS_PARTS.test(v));
const isMessage = (c) => called(c).some((v) => SENDS.test(v) || SENDS_PARTS.test(v));
/** Web pages and other programs can have a command line in them, too. */
const isCommandLine = (c) => canWrite(c) && called(c).some((v) => /^(?:terminal|console prompt)(?![\p{L}\p{N}])|xterm/iu.test(v));
const shown = (c) => `“${String(c.name || c.hint || c.key).replace(/\s+/g, " ").trim().slice(0, 60)}”`;
const sayControl = (c) => (c.name || c.hint || c.key ? shown(c) : `a ${c.role} without a name`);

/** A step in words, for the question card and the answer. */
export function sayStep(step, control = null) {
  const on = control ? sayControl(control) : null;
  const key = String(step.key ?? "").replace(/^./, (c) => c.toUpperCase());
  if (step.do === "open") return `open ${step.program}${step.target ? ` with ${String(step.target).slice(0, 200)}` : ""}`;
  if (step.do === "click") return `press ${on}`;
  if (step.do === "type") return `write into ${on}${step.enter ? " and press Enter" : ""}`;
  if (step.gesture) return `${step.do} with the ${step.gesture.button} button in ${on}`;
  if (step.do === "press") return `press the key ${key}${on ? ` in ${on}` : ""}`;
  return `scroll${on ? ` in ${on}` : ""}`;
}

/**
 * Does it give a permission? "never" when it plainly does. In a long name of a
 * button the word may stand anywhere, then the user decides: "ask". A link or a
 * text has to begin with it: "How to allow pop-ups" and "Trust Center" are pages.
 */
function permission(c, name) {
  if (canWrite(c)) return null;
  const words = wordsIn(name);
  const first = begins(name, PERMITS, PERMITS_PARTS);
  if (isButton(c)) return PERMITS.test(name) || PERMITS_PARTS.test(name) ? (first || words <= 5 ? "never" : "ask") : null;
  return first && !/^trust\b/.test(name) ? (words <= 3 ? "never" : "ask") : null;
}

function judgeClick(c, look) {
  const name = nameOf(c);
  if (c.secret) return { never: "That is a password field." };
  const permits = permission(c, name);
  if (permits === "never") return { never: "That button gives a permission. Only the user does that." };
  if (isOwnPage(c.name) || (!canWrite(c) && namesHome(c.name, look.home))) return { never: OWN_PAGE };
  if (permits) return { ask: "it could give a permission" };
  if (!name && !canWrite(c)) return { ask: "it has no name" };
  if (riskyName(c)) return { ask: "it can't be taken back" };
  if (CONFIRMS.test(name) && look.risky) return { ask: "this window is about something that can't be taken back" };
  return null;
}

// ── approved views ───────────────────────────────────────────────────────────

/** Only a part of the picture, no button: without a name it is free space. */
const isArea = (c) => ["view", "document", "group", "picture", "text", "list"].includes(c?.role);

/** What of a control can be seen in its view. */
export function visiblePart([x, y, width, height], [left, top, wide, high]) {
  const [a, b] = [Math.max(x, left), Math.max(y, top)];
  return [a, b, Math.max(0, Math.min(x + width, left + wide) - a), Math.max(0, Math.min(y + height, top + high) - b)];
}

/**
 * A press on a button. In an approved view it lands on a point, so everything that
 * lies there counts: a hold in the middle of a page may be a click on its Send
 * button, and a drag may end on one. The name of the whole page is no button.
 * `under` says what it was, so that a yes for it isn't one for everything in the view.
 */
function judgePress({ gesture = null }, c, look) {
  if (!look.view) return judgeClick(c, look);
  const [x, y, width, height] = c.place ? visiblePart(c.place, look.view.place) : [0, 0, 0, 0];
  if (!width || !height) return gesture ? { never: "That lies outside the view." } : judgeClick(c, look);
  const points = (gesture ? [gesture.from, gesture.to].filter(Boolean) : [[0.5, 0.5]]).map(([h, v]) => [x + h * width, y + v * height]);
  const liesThere = ({ role, on, place }) => !["view", "document"].includes(role) && on !== false && place && points.some(([h, v]) => h >= place[0] && v >= place[1] && h <= place[0] + place[2] && v <= place[1] + place[3]);
  const judge = (b) => {
    const verdict = b.role === "view" || (isArea(b) && !nameOf(b)) ? null : judgeClick(b, look);
    if (!verdict || b.id === c.id) return verdict;
    return verdict.never ? { never: `${sayControl(b)} lies there. ${verdict.never}` } : { ask: `${sayControl(b)} lies there, and ${verdict.ask}`, under: [b.role, nameOf(b)] };
  };
  const verdicts = [c, ...look.controls.filter(liesThere)].map(judge);
  const worst = verdicts.find((v) => v?.never) ?? verdicts.find(Boolean);
  return worst ?? (look.more && isArea(c) ? { ask: "not everything in this view could be read, so nobody knows what lies there" } : null);
}

/** A small window of its own and no page: there Enter presses the main button, wherever the cursor is. */
const isDialog = (look) => look.controls.length <= 40 && !look.controls.some((c) => c.role === "document") && !programIs(look.window.program, EXPLORER);

/** Enter presses whatever the window thinks is meant, so its buttons count. So does the space bar outside a field. */
function judgeEnter(c, look) {
  if (isPressable(c)) return judgeClick(c, look);
  const writes = canWrite(c);
  if (writes && isAddress(c)) return leadsHome(c.value, look.home) ? { never: OWN_PAGE } : null;
  const finds = writes && isSearch(c);
  if (finds && !isDialog(look)) return null;
  if (writes && !finds && isMessage(c)) return { ask: "Enter could send it" };
  // In an editor it is a new line.
  if (writes && c.role === "document") return null;
  const buttons = look.controls.filter((b) => b.on !== false && ["button", "link"].includes(b.role));
  const permits = buttons.filter((b) => permission(b, nameOf(b)));
  if ((!writes || isDialog(look)) && permits.some((b) => permission(b, nameOf(b)) === "never")) return { never: "That key could give a permission. Only the user does that." };
  const button = permits[0] ?? buttons.find((b) => riskyName(b) || (look.risky && b.role === "button" && CONFIRMS.test(nameOf(b))));
  return button ? { ask: `that key could press ${shown(button)}` } : null;
}

/** An address field opens what is written into it. In the Explorer that can be a program. */
function judgeAddress(c, { text, clear }, look) {
  if (!text.trim()) return null;
  // Also in two halves: what stands there already counts, too.
  if (isAddress(c) && [text, clear ? text : `${c.value ?? ""}${text}`].some((t) => leadsHome(t, look.home))) return { never: OWN_PAGE };
  if (/^\s*(?:javascript|vbscript|data|file|ms-[\w-]+|shell):/i.test(text)) return { never: "Only web pages belong into an address field." };
  if (/^\s*(?:about|chrome|edge|brave|opera|vivaldi|(?:[\w-]+-)?extension):/i.test(text)) return { ask: "it leads to the settings of that program" };
  if (!programIs(look.window.program, EXPLORER) || (isSearch(c) && !isAddress(c))) return null;
  // Not a folder of another computer either: Windows would sign in there by itself.
  const isFolder = /^\s*[a-z]:[\\/][^"<>|*?]*$/i.test(text) && !text.split(/[\s\\/]+/).some((part) => RUNS.test(part));
  return isFolder ? null : { never: "In the Explorer that would start a program. Use the step “open”." };
}

/**
 * One step in a window that was looked at.
 * @param {object} step     do, text, key, enter, gesture…
 * @param {object|null} control  the control it is for
 * @param {{ window: object, controls: object[], risky: boolean, home?: object, view?: object|null, more?: number }} look
 *   `view`: what the user has approved there, proven by this look, see surfaces.mjs
 * @returns {{ never: string } | { ask: string, under?: string[] } | null}  null: go
 */
export function judgeStep(step, control, look) {
  const { view = null } = look;
  const never = view?.page ? neverPage(view.page, look.controls, look.home) : neverWindow(look.window, look.controls, look.home);
  if (never) return { never };
  // Keys go to whatever has the focus in that window, and in an IDE's that may be its chat.
  if (view?.page && ["type", "press"].includes(step.do) && neverWindow(look.window, [], look.home)) return { never: "Nothing is typed inside the window of an IDE. In such a view there are click, scroll, hold and drag." };
  if (step.gesture && !view) return { never: "Hold and drag go only into a view that the user has approved." };
  if (control?.secret) return { never: "That is a password field." };
  // Without a control the keys go to whatever has the focus.
  const c = control ?? look.controls.find((x) => x.focused) ?? null;
  const moves = step.do === "scroll" || (step.do === "press" && !["enter", "space", "delete", "backspace"].includes(step.key));
  if (!moves && isCommandLine(c)) return { never: "Commands are typed there. Use your own terminal." };
  let verdict = null;
  if (step.do === "type") {
    if (containsSecret(step.text)) return { never: "That text looks like it has a password or key in it." };
    if (called(c).some((v) => PASSWORDS.test(v))) return { never: "That is a password field." };
    if (called(c).some((v) => PRIVATE.test(v))) verdict = { ask: "that field is for money or identity" };
    else if (!called(c).length) verdict = { ask: "it has no name" };
    else if (isSearch(c) || programIs(look.window.program, EXPLORER)) verdict = judgeAddress(c, step, look);
    // A line break in a text is the key Enter.
    if (!verdict && (step.enter || /[\r\n]/.test(step.text))) verdict = judgeEnter(c, look);
  } else if (step.do === "click" || step.gesture) verdict = judgePress(step, c, look);
  else if (step.do === "press") {
    if (step.key === "enter" || (step.key === "space" && !canWrite(c))) verdict = judgeEnter(c, look);
    else if (["delete", "backspace"].includes(step.key) && !canWrite(c)) verdict = { ask: "it could delete what is selected" };
  }
  return verdict ?? (!moves && isSettings(look.window) ? { ask: "it changes the settings of this computer" } : null);
}

/**
 * Does this window ask about something that can't be taken back? Then even "OK"
 * asks. A page full of text has such words anywhere, so there only a question counts.
 */
export function isRiskyWindow({ title }, controls) {
  const texts = [title, ...controls.filter((c) => ["text", "group", "document"].includes(c.role)).map((c) => c.name)].map((t) => low(t).slice(0, 400));
  const small = controls.length <= 40;
  return texts.some((t) => FOR_GOOD.test(t) || FOR_GOOD_PARTS.test(t) || (isRisky(t) && (small || /[?？؟]/.test(t))));
}

/** Is this step about an address? Then what stands in the field now decides, too, and a look from before isn't enough. */
export function isAboutAddress(step, control, look) {
  const c = control ?? look.controls.find((x) => x.focused) ?? null;
  return canWrite(c) && isAddress(c) && (step.do === "type" || step.key === "enter");
}

/**
 * Another computer (\\server\share). And a drive of Windows, on a system that has none: Linux and
 * a Mac take both for odd file names in this project.
 */
const ELSEWHERE = process.platform === "win32" ? /^[\\/]{2}/ : /^(?:[\\/]{2}|[a-z]:[\\/])/i;

/**
 * Starting a program, with a page or a file.
 * @returns {{ verdict, target }}  `target` as the helper gets it
 */
export function judgeOpen({ program, target = null }, repoRoot, home = NOWHERE) {
  const name = String(program ?? "").trim();
  const place = neverWindow({ program: name, title: "" });
  if (place || SHELLS.test(name)) return { verdict: { never: place ?? "Commands are typed there. Use your own terminal." }, target: null };
  if (/[\\/:*?"<>|]/.test(name) || !name) return { verdict: { never: "Name an installed program, like “msedge”, not a path." }, target: null };
  const asks = isSettings({ program: name, title: name }) ? { ask: "it changes this computer" } : null;
  if (target === null || target === "") return { verdict: asks, target: null };
  const text = String(target).trim();
  if (containsSecret(text)) return { verdict: { never: "That address looks like it has a password or key in it." }, target: null };
  let url = null;
  try {
    url = new URL(text);
  } catch {}
  if (url && ["http:", "https:"].includes(url.protocol)) {
    if (url.username || url.password) return { verdict: { never: "That address has a sign-in in it." }, target: null };
    if (leadsHome(url.href, home)) return { verdict: { never: OWN_PAGE }, target: null };
    return { verdict: asks, target: url.href };
  }
  // "C:\\a.txt" looks like an address to URL, too.
  if (url && url.protocol.length > 2 && url.protocol !== "file:") return { verdict: { never: "Only web pages (http, https) and files can be opened." }, target: null };
  let file;
  try {
    file = url?.protocol === "file:" ? fileURLToPath(url) : resolve(repoRoot, text);
  } catch {
    return { verdict: { never: "That isn't a file of this computer." }, target: null };
  }
  const inside = relative(resolve(repoRoot), file);
  if (RUNS.test(file)) return { verdict: { ask: "opening that file runs it" }, target: file };
  if (ELSEWHERE.test(text) || inside.startsWith("..") || isAbsolute(inside)) return { verdict: { ask: "that file isn't in this project" }, target: file };
  return { verdict: asks, target: file };
}
