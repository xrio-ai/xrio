// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"
import { notContentNames } from "./Cleaning.ts"
import { isFrame, isHiddenByStyle, shownTextLengthOf, shownTextsUnder } from "./MainContent.ts"
import {
  childrenOf,
  collapseWhiteSpace,
  descendantsOf,
  isAPageTitle,
  isElement,
  isHtmlIn,
  isHtmlInTree,
  isText,
  type Place,
  placeWithin
} from "./Parsing.ts"

/**
 * What a page shows, measured for judging its Verdict. Each measure is general:
 * none recognizes a particular site or anti-bot vendor. None reads the
 * fallback HTML a frame, a page of frames, a plugin, a video or a sound holds
 * for a browser without them, which a browser that has them never shows: a
 * page whose body is only a frame shows the frame's document, which a Fetch
 * does not read, as a page of frames does.
 */
export const PageSignals = Schema.Struct({
  /**
   * The words of the text a page's body shows, in any language: the text
   * `characters` reads under the body; the text of a drawing's `<defs>`, which
   * a `<use>` may draw elsewhere, whether or not one does; and the text of an
   * HTML `<title>` inside another element than `<head>` or `<body>`, which is
   * that element's own and which a browser shows, as each entry's title in a
   * feed or other XML page read as HTML. A page's own title, right inside
   * `<head>` or `<body>`, never counts, wherever the parse put it: a script
   * may put an element, such as a frame, into `<head>` before the title,
   * which a browser keeps there, but the page's HTML, parsed again, ends the
   * head at that element and puts the title in the body. Markdown and text
   * leave that title out, so a page whose only words are its title's has
   * none for them. Nor does a drawing's or a formula's name or description
   * count, which a browser does not draw. Text an element with the `hidden`
   * attribute holds counts, as it does for `characters`.
   */
  words: Schema.Int,
  /**
   * The characters of text the page shows, as Unicode code points, each run
   * of white space as one and none at either end: its title, the first HTML
   * `<title>` in the document a browser that runs scripts builds, wherever it
   * sits, which a browser shows as the page's name; and its body's text
   * outside scripts, styles, templates and `<noscript>`. It leaves out every
   * other HTML `<title>`, which a browser hides; and what a
   * drawing or a formula holds and does not draw, its `<title>`, `<desc>`, `<metadata>`, `<defs>`, `<annotation>` and
   * `<annotation-xml>`. The title is looked for in those too, but not in
   * templates or `<noscript>`. Each element is read as the parser placed it,
   * HTML's or a drawing's or a formula's, as the page's DOM does not tell, so
   * a `<desc>` or an `<annotation>` among HTML's elements, one HTML does not
   * know, is drawn and counts.
   *
   * It reads the page's markup, not what a browser draws, so text a page
   * hides in a way this does not know, as a style does, counts. The known
   * limits, each stated with the way it errs:
   *
   * - Text nodes are joined with a space, so that text in blocks side by side
   *   is not run together, and inline elements side by side with no space
   *   between them count one more each: long.
   * - The page is read once its shadow roots are in place, so a `<title>` in
   *   a host's light tree is found only where a slot shows it, and in the
   *   order the slots show it: either way.
   * - A drawing's and a formula's elements are read where they sit: a
   *   definition in a `<defs>` drawn where something refers to it, a `<use>`
   *   or a fill, a stroke, a marker, a clip or a mask, is not counted, short;
   *   a `<symbol>`, `<pattern>`, `<marker>`, `<clipPath>` or `<mask>` outside
   *   a `<defs>`, which a browser draws only where something refers to it,
   *   and a formula's `<mphantom>` are, long.
   * - In XML a browser renders, such as a feed, an entry's `<title>` is read
   *   as an HTML one and not counted: short.
   */
  characters: Schema.Int,
  /**
   * Whether an element is named for a CAPTCHA, as `captchaSelector` names
   * one: an id, class or name, or the address of a frame or of an element
   * with one of those, containing "captcha". Hidden form fields do not
   * count. Read from the HTML alone, so an element nobody sees counts too.
   */
  captcha: Schema.Boolean,
  /**
   * After how many seconds a `<meta http-equiv="refresh">` reloads the page or
   * leaves it, when the page has one: `Infinity` for a delay of more digits
   * than a number holds, which never comes.
   */
  refreshAfter: Schema.UndefinedOr(Schema.Number),
  /** Whether the page has a password field, as a sign-in form has. */
  passwordField: Schema.Boolean,
  /** Whether the page has a form: a `<form>` element, which asks its visitor for something. */
  form: Schema.Boolean,
  /**
   * How many links the page shows: `<a>` and `<area>` elements with an
   * `href`. A site's own page leads on to the rest of the site; a page served
   * in its place rarely leads anywhere.
   */
  links: Schema.Int,
  /**
   * Whether the page's title or text says it is checking its visitor: that
   * it verifies the visitor is a person, or checks the browser.
   *
   * In other languages than English, it reads what such a check says to its
   * visitor, that it is checking the visitor is not a robot or a bot, in
   * common translations, as "что вы не робот", "dass Sie kein Roboter sind",
   * "que vous n'êtes pas un robot", "que no eres un robot" or "您不是机器人"
   * (`checkPhrasesInOtherLanguages`). Each addresses the visitor, or, where
   * a language leaves out the person, says it as a clause to be confirmed;
   * the first person, "Я не робот", names a series, a song or a form's own
   * checkbox as often as a check, and is not read. It is read where a check
   * names itself: in the page's title, or in a heading (`<h1>` to `<h6>`, or
   * an element whose `role` attribute holds the word `heading`, in any case)
   * outside elements with the `hidden` attribute and outside a form with
   * two fields or more to type in, whose heading asks of a contact form's
   * sender what its own checkbox does, where a check asks for one answer at
   * most; outside a quotation there, between «», ‹›, “”, ‘’, „“, ‚‘, "",
   * 「」 or 『』, a run of straight double marks read as one, between straight
   * single marks, one with no letter or digit before it up to one with none
   * after it, or in a `<q>`, as a search that found nothing for those words
   * quotes them, a typographic or straight apostrophe between two letters
   * opening and closing none; and not in a
   * question after a word for "if" earlier in it, as a help page's "Что
   * делать, если вы не робот?" asks, though a check's own "Klicken Sie auf
   * Weiter, wenn Sie kein Roboter sind" is read. A help page's sentence on a
   * device that is not a robot is in no heading. A heading is read as a
   * browser draws it, with nothing between two text nodes that inline markup
   * splits, as "请确认您<strong>不是机器人</strong>", "로봇이
   * <strong>아님</strong>을" or "l’<em>aide</em>", and a space for a line
   * break or a block, and with nothing of what a reader does not see inside
   * it: text in an element with the `hidden` attribute, a `<dialog>` left
   * closed, an element an inline style hides, or what a closed `<details>`
   * folds. Each phrase stands as words of their own, with no
   * letter or digit of any script beside them, but for the Chinese, Japanese
   * and Korean ones, which may have letters beside them; and a heading in
   * Turkish capitals, as "DEĞİLSİNİZ" or "OLMADIĞINIZI", says it as in lower
   * case.
   *
   * In those languages it also reads, in the page's title or any block of
   * text a reader sees, what such a check says it does while it runs:
   * that it is checking its visitor's browser, as a verb at work or as the
   * noun such a check names itself with, as "Проверяем браузер", "Проверка
   * браузера", "Ihr Browser wird überprüft", "Vérification de votre
   * navigateur" or "正在检查您的浏览器" (`browserCheckPhrasesInOtherLanguages`),
   * outside the quotations and `<q>`s a heading's claim is read outside, as
   * a search that found nothing for those words quotes them. A block is the
   * text of a paragraph, a heading, a list's item, a cell, a `<div>` or any
   * other element a browser lays out on lines of its own, its inline markup
   * read through, a `<br>` or an `<hr>` ending a line as a block does; a reader does not see text in an element with the `hidden`
   * attribute, a `<dialog>` left closed, an element an inline style hides, or
   * what a closed `<details>` folds (`seenBlocksOf`). Not what a page
   * asks its visitor to do, as "Проверьте браузер", "Überprüfen Sie Ihren
   * Browser" or "브라우저를 확인하는 방법" ("how to check your browser").
   *
   * Its limits:
   * a check that says it checks the visitor is not a robot only in its text,
   * or in the first person, or in another language, or in other words, names
   * none; nor does one that checks the browser in a language other than those,
   * or in other words; a site's own page that says it checks its visitor's
   * browser in those words outside quotation marks, as a help page on such
   * checks or a search that echoes those words unquoted does, names one; a
   * stray quotation mark sets aside what follows it up to the next, so a
   * check whose words sit between two such marks names none; text a
   * stylesheet hides counts as seen; a heading a style hides outside such a
   * form is read, as `characters` reads text a style hides; and a
   * site's own thin page that leads nowhere and is titled or headed so,
   * outside quotation marks, names one.
   *
   * A check that asks its visitor to hold a button down says "press", "and"
   * or "&", and "hold", with a space or an ASCII hyphen between each and the next, as
   * "press and hold", "press & hold" and "press-and-hold". Those words count
   * too, but only when the page's title or text also, anywhere, says "a
   * human", or denies a robot or a bot: "not", then "a" or "an" or neither,
   * then "robot", "robots", "bot" or "bots"; or "no robots" or "no bots".
   * Each is read as words of their own as a regular expression's `\b` reads
   * them: with no ASCII letter, digit or "_" on either side, so a word that
   * runs on in a letter outside ASCII, as "a humanó", still holds one.
   */
  namesACheck: Schema.Boolean,
  /**
   * Whether the page's title or text says it is powered and protected by a
   * service, as a check in the browser that shows nothing else says of
   * itself while it runs. A site's own page may say so of a service in its
   * footer, so the Verdict reads it only on a page that is thin and leads
   * nowhere.
   */
  namesAProtection: Schema.Boolean,
  /**
   * Whether the page's title, or text it draws outside elements with the
   * `hidden` attribute, says the site took its visitor for a bot: that the
   * site, as "we", "made us" or "our system", "site" or "website", thinks the
   * visitor is one. It is not read in a sentence in which "if", "when",
   * "whenever", "unless" or "whether" comes before it; nor after a quotation
   * mark earlier in its sentence, in the same text node, that no mark has
   * closed before it, "’" closing a single one, and a straight single one
   * opening one only at the sentence's start or after white space, so not
   * after a bracket, as in "('…')"; nor across two text nodes, as a title and
   * the text after it. A quotation that opened in an earlier sentence or
   * another element, as HTML's `<q>`, is read as any other text. A sentence
   * ends at ".", "!" or "?" and white space before a capital letter. A site
   * says that of its reader only on a page that stands in place of the one
   * asked for; a message it keeps hidden until it is needed is not shown, nor
   * is a title that has the `hidden` attribute or sits under an element that
   * has it, as for the rest of its text. Neither is text a browser never
   * draws, as `characters` leaves it out: the fallback of a frame, a page of
   * frames, a plugin, a video or a sound, and what a drawing or a formula
   * holds and does not draw where it sits; but a drawing's `<defs>` is read,
   * since a `<use>` draws it elsewhere. The limits:
   * - Text under any other element is read as drawn, as a closed
   *   `<details>`'s, or a `<canvas>`'s fallback.
   * - A drawing's `<defs>` is read whether or not a `<use>` draws it, and
   *   also where the only `<use>` that draws it has the `hidden` attribute.
   * - What `hidden` holds stays out even where a `<use>` draws it, and a
   *   `<use>` that draws a fallback or a drawing's description is missed.
   */
  suspectsABot: Schema.Boolean,
  /**
   * Whether the page's title or text says its visitor's access was refused:
   * denied, blocked, restricted or forbidden, or held back for unusual or
   * automated traffic, or for unusual behavior the site says it detected or
   * noticed, or unusual traffic or activity in another language than
   * English, beside the visitor's own network, device or browser.
   *
   * Unusual behavior, and the unusual traffic or activity of other languages,
   * in common translations in the languages `namesACheck` reads, as
   * "необычный трафик", "ungewöhnlichen Datenverkehr", "trafic inhabituel" or
   * "异常流量", name a road's traffic, a pet's behavior or a monitor's report
   * as often as a refusal, so they are read only in a notice
   * (`holdsAnUnusualTrafficNotice`): in one sentence of one block of text a
   * reader sees, as `namesACheck` reads blocks, with the visitor's own
   * network, computer, browser, device, address or connection, as "your
   * network", "из вашей сети", "de votre réseau" or "您的网络", as "We've
   * detected unusual behavior on either your network or your browser"; in a
   * sentence that negates nothing, as a network's report says "Aucun trafic
   * inhabituel sur votre réseau", "No se detectó tráfico inusual en tu red" or
   * "We haven't detected unusual behavior on your network" (`negation`); and outside quotations and
   * `<q>`s, as `namesACheck` reads a browser's check. A sentence ends at ".",
   * "!" or "?" before white space or the block's end, so the dots of an
   * address end none, or at "。", "！" or "？". Korean names the network with
   * no word for the visitor, so its words for the network stand alone. Its
   * limits: a notice that puts the two in two sentences or two blocks, or
   * says them in other words, names none; so does one whose sentence also
   * negates something else, as "Мы не можем открыть страницу: обнаружен
   * необычный трафик из вашей сети"; a page that says them unquoted, as an
   * article explaining such a notice in its own sentence, says them too; and
   * English "unusual traffic" and "unusual activity" are read anywhere, as
   * before.
   */
  namesARefusal: Schema.Boolean,
  /**
   * Whether the page's title, which a browser shows as its name, refuses the
   * request for it: a whole part of it, between separators (a dash or a dot
   * with a space on each side, or a pipe however spaced) or the title's ends,
   * says access to it was denied, restricted or forbidden, as "Access Denied"
   * or "Access is restricted"; that its visitor or the request was blocked, as
   * "You have been blocked" or "Request blocked"; or gives the status,
   * "Forbidden" or "403 Forbidden", "Error" before it or not. A clause before
   * it that ends in a comma or a colon, as "Sorry," or "Error:", is let be.
   * So "Access Denied - The Shop" and "The Shop|403 Forbidden" refuse. A site
   * names a page so when it serves it in place of the one asked for, whatever
   * menus it draws around it. Not such words inside a longer name, as "Access
   * Denied Events Report", "403 Forbidden Responses Report" or "403
   * Forbidden: Responses Report", since a colon leads on to what the page is
   * about; nor unusual or automated traffic, which a site's own report names,
   * nor what else is restricted, as "Why parking is restricted downtown". Its
   * limit: a site's own page whose title is such words alone, as an article
   * titled "Access Denied" may be, is read as refusing too.
   */
  titleRefusesAccess: Schema.Boolean,
  /**
   * Whether the page's title, which a browser shows as its name, names
   * signing in: a part of it, between separators (as `titleRefusesAccess`
   * reads them, or a colon, after which a site's name gives way to the
   * page's own, as in "Example: Log In or Sign Up") or the title's ends,
   * starts or ends with words for signing in. Those are "log in", "sign in",
   * "log on" or "sign on", apart, with a hyphen or run together, as "Login"
   * or "Sign-In", the hyphen ASCII's or a typographic one, and their
   * common translations, as "登录", "ログイン", "로그인", "Anmelden", "Connexion", "Iniciar sesión" or "Войти". Each
   * stands as a word of its own, with no letter or digit beside it, but for
   * the Chinese, Japanese and Korean ones, which may have letters beside
   * them: Chinese and Japanese set no space between words, and Korean joins
   * a word to the endings after it, as "로그인하기". So "Log In or Sign Up", "Sign in - Example", "Example Login" and
   * "登录_Example" name it, and "How to log in to your router" does not. A
   * site names a page so when the page asks its visitor to sign in. Its
   * limits: a site's own page whose title starts or ends so, as a help page
   * titled "Login problems", names it too; a sign-in page titled with the
   * site's name alone, or in other words, names it not.
   */
  titleNamesSignIn: Schema.Boolean,
  /**
   * Whether the page plays a video or a sound that a reader can play, or that
   * plays itself: an HTML `<video>`, or an `<audio>` with `controls` or
   * `autoplay`, that is in no element with the `hidden` attribute and has a
   * source, as a browser chooses it: its own `src` when it has one, not blank,
   * and otherwise a `<source>` in it with one. A player whose `src` is blank,
   * which its script fills in, plays nothing until the script runs, whatever
   * its `<source>` elements say; and a sound with neither, as a notification's,
   * plays only when a script plays it. Such a player is the page's content
   * however few words it shows, while what it holds for a browser without it
   * is left out, as any fallback is. Not an `<embed>`, an `<object>` or a
   * frame, which may hold another document that a Fetch does not read. Read
   * from the HTML alone, so a player a style hides counts too.
   */
  playsMedia: Schema.Boolean,
  /**
   * Whether the page states that it was refused with status 403, and names
   * no other status. One text node it shows, its title's included, outside
   * a heading (`<h1>` to `<h6>`, or an element whose `role` attribute holds
   * the word `heading`, in any case) and elements with the `hidden`
   * attribute, holds nothing but 403:
   * - with "status", "error" or "HTTP" before it, then an optional " code",
   *   an optional colon and an optional space, as "Status: 403", "Error
   *   code: 403" or "HTTP403";
   * - or with "Forbidden" or "error" after it, as "403 Forbidden".
   *
   * And the text it shows outside elements with the `hidden` attribute, its
   * title included, names no other number from 100 to 599, a run of three
   * digits. A page about HTTP statuses names other statuses, or 403 again
   * where it explains it, or names it in a heading. The limits:
   *
   * - A page that names 403 once, in such a text node outside a heading,
   *   and no other such number, is read as stating its own; so is a page
   *   whose title alone states it.
   * - A refusal that states its status in a heading, or that names any other
   *   such number, as "180 days" or "1,250", is missed; so is one that names
   *   403 again anywhere it shows, as a title of "Error 403" over "Status:
   *   403" or over "The server answered with error 403.", since the count of
   *   such numbers then finds two.
   * - Text a browser does not draw but that no `hidden` attribute hides, as
   *   a drawing's description, is read as shown, and a field's value is not
   *   read.
   */
  statesItIsForbidden: Schema.Boolean,
  /**
   * Whether the page's title, or text it does not hide with the `hidden`
   * attribute, says an error happened: "something went wrong", or "a
   * client-side exception has occurred". A page that says only that an error
   * happened claims no more than that: neither that it refuses its visitor
   * nor that it checks one. A message a page keeps hidden until it is needed,
   * as a check does for when its script cannot load, is not shown. The
   * limits:
   * - The text is read joined, so a phrase may run from one text node into
   *   the next, the title's included.
   * - A page that quotes a phrase, or mentions it, is read as saying it.
   * - Text a browser does not draw but that no `hidden` attribute hides, as a
   *   drawing's description, is read as shown.
   * - English only: a page that says it failed in other words, or in another
   *   language, names none.
   */
  namesAnError: Schema.Boolean,
  /**
   * Whether the page's body draws nothing but one frame: it holds a single
   * `<iframe>`, and no text a browser draws outside it (as `characters`
   * reads text, so not the fallback the frame holds for a browser without
   * frames), nor an element that draws something without text: an image, a
   * drawing, a canvas, a formula, a video, a sound, an embedded object or
   * plugin, or a form's field or button, but for a hidden field. A site
   * serves a page so whose document is the frame's, as a refusal in a frame
   * as large as the page is. Read from the HTML alone: whether the frame is
   * drawn, and how large, is the browser's to tell. Its limits are
   * `characters`': text a page hides in a way this does not know, as a style
   * does, counts, and an element hidden so counts too.
   */
  onlyAFrame: Schema.Boolean,
  /**
   * Whether the page's main content, as Markdown and text find it, is a
   * short notice that asks its visitor to click, tap or press a button to
   * continue: what a reader sees of it, with the heading Markdown and text
   * put above it, shows fewer than `shortMainContent` characters, and a
   * sentence of it asks so in the words such notices use, which name the
   * act of continuing (`continuePhrases`), as "To continue, please click the
   * button below", "Continue shopping", "Klicken Sie auf Weiter" or
   * "点击继续", and asks for nothing else (`otherRequest`): not to hold a
   * button down, as a check asks ("press and hold"), not to read, watch or
   * listen on, as a link to an article's rest asks ("continue reading"), and
   * not to open a link or an email ("click the link in your email to
   * continue"). And the page offers a button to press (`offersAButton`): a
   * `<button>`, an `<input>` that submits or is a button, or an element with
   * a button's role, outside the page's frame, its header, menus, footer and
   * asides, and outside any form with a field to type in, as a search box
   * is. A page that asks its visitor to follow a link asks no such thing,
   * nor does one whose only button is its search box's. A site may stop a
   * visitor it doubts on such a notice, among its full menus and footer,
   * before the page asked for; the menus and footer, however many links they
   * hold, are not read. The main content is the one found before Markdown
   * and text give the whole page for a sliver of it, and none is found, as
   * for them, when it is mostly a dialog's text, the page's footer's, or
   * outside the main region the page marks, or when the page is too large or
   * too deep to search. It is searched for only on a page whose text, or the
   * text Markdown and text read, as a `<noscript>`'s in `http` Mode, holds
   * such words somewhere. The limits:
   * - A site's own short page that asks so, as an empty basket that offers
   *   "Continue shopping", asks it too.
   * - A sentence that names one of the other requests' words for another
   *   reason, as "while we hold your basket", asks nothing; and sentences are
   *   told apart by their marks, so two lines with none between them, as a
   *   heading and the text after it, are read as one.
   * - A notice that asks in other words or another language, or whose main
   *   content shows more than that, asks nothing; so does one that asks to
   *   click for another end, as "To download your invoice, click the button
   *   below", and one whose button sits in its header or footer.
   */
  asksToContinue: Schema.Boolean,
  /**
   * Whether the page is headed as a CAPTCHA: its title holds a word that ends
   * in "captcha", as "Captcha" or "ImageCaptcha" do, with no letter or digit
   * after it; and the first heading a reader sees (`<h1>` to `<h6>`, or an
   * element whose `role` attribute holds the word `heading`, in any case),
   * outside a form that asks for more than a CAPTCHA's answer, two fields or
   * more to type in, or an address, a password, a telephone number, a link or
   * a message, as a newsletter's sign-up or a feedback form does, whose
   * heading names a step of that form, says to its visitor, outside its quotations and
   * `<q>`s, that it checks the visitor is a person, and neither asks nor says
   * how. A reader does not see a heading that is or sits inside an element
   * with the `hidden` attribute, a `<dialog>` left closed, an element an
   * inline style hides, or what a closed `<details>` folds, nor text inside a
   * heading hidden so. It says so in English addressing the visitor, "you are
   * human", "not a robot" or "checking your browser", as "Let's confirm you
   * are human", and not only by a name, "Human verification", which a guide to
   * setting one up heads itself with; or in another language as `namesACheck`
   * reads a heading's claim that the visitor is not a robot, as "Подтвердите,
   * что вы не робот". It asks or says how when it holds "?", "？" or "¿",
   * starts with a word for "how", "what", "why", "when", "where", "which" or
   * "who" in English or the languages `namesACheck` reads, or ends with a
   * word for "the way to", as Japanese and Korean put it last, "方法" or
   * "방법", or puts that word before a subtitle, after a colon, a dash, a bar
   * or a bracket (`askingHeading`). A site titles a page so where it serves a
   * CAPTCHA in place of the page asked for, at whatever length it explains
   * it. An article or a help page about CAPTCHAs heads itself with its
   * subject, a question or how to do something, or quotes the check, as
   * "CAPTCHA", "Why am I asked to show I'm not a robot?", "How to verify you
   * are human" or "What to do when you see “Let’s confirm you are human”",
   * whatever its later headings say. Its limits: a site's own page titled
   * with such a word whose first heading says, unquoted and in no question,
   * that it checks its visitor, as a CAPTCHA's demonstration page does, is
   * headed so; a heading hidden only by a stylesheet counts as seen; and a
   * CAPTCHA whose first heading is another, as a site's name, or names the
   * check only, as "Security check", is not headed so.
   */
  headedAsACaptcha: Schema.Boolean
})
export type PageSignals = typeof PageSignals.Type

// Words as the language of the text marks them: languages such as Chinese,
// Japanese and Thai put no spaces between words.
const segmenter = new Intl.Segmenter("und", { granularity: "word" })

// Elements whose content a page never shows, which cleaning removes, and
// `<noscript>`, which a browser that runs scripts never shows. A page whose
// words are all in `<noscript>` often says only to turn JavaScript on, or is
// a site's refusal, so it is judged to show none rather than to be the site's
// own page; this holds in every Mode, `http` included, where the Formats
// keep `<noscript>`.
const unshown: ReadonlySet<string> = new Set([...notContentNames, "noscript"])

/**
 * Whether `node` is a fallback's content: what an HTML frame, page of frames,
 * plugin, video or sound holds for a browser without them (`fallbackNames`),
 * not a formula's element of the same name. The element itself is not, so
 * that a frame's address is still read; nor is a `<title>` there, which may be
 * the page's, as a browser takes it from anywhere in its document.
 */
const inAFallback = (node: Node): boolean => {
  const parent = node.parentNode
  return parent !== null && isElement(parent) && fallbackNames.has(parent.localName) &&
    !(isElement(node) && node.localName === "title") && isHtmlInTree(parent)
}

/** Whether `element` plays a video or a sound, as `PageSignals.playsMedia` reads it. */
const playsMedia = (element: Element): boolean =>
  (element.localName === "video" ||
    (element.localName === "audio" && (element.hasAttribute("controls") || element.hasAttribute("autoplay")))) &&
  hasASource(element) && element.closest("[hidden]") === null && isHtmlInTree(element)

/**
 * Whether `player` has something to play, as a browser chooses it: its own
 * `src` when it has one, which a blank one leaves with nothing, whatever its
 * `<source>` elements say; otherwise a `<source>` whose `src` is not blank. A
 * player shipped with a blank source, which its script fills in, plays
 * nothing until the script runs.
 */
const hasASource = (player: Element): boolean => {
  if (player.hasAttribute("src")) return namesASource(player)
  return childrenOf(player).some((child) => isElement(child) && child.localName === "source" && namesASource(child))
}

/** Whether `element`'s `src` is not blank. */
const namesASource = (element: Element): boolean => (element.getAttribute("src") ?? "").trim() !== ""

/**
 * The nodes under `root` that a page shows, in document order: each node is
 * looked at once, and an element whose content the page never shows is
 * skipped with all under it, as is a fallback's content (`inAFallback`), so
 * that the walk grows with the page's size, whatever its depth.
 */
const shownUnder = (root: Node): Array<Node> =>
  descendantsOf(root, (node) => (isElement(node) && unshown.has(node.localName)) || inAFallback(node))

/** The words `texts` hold, as the language of each marks them. */
const wordsIn = (texts: ReadonlyArray<Text>): number => {
  let words = 0
  for (const text of texts) {
    for (const segment of segmenter.segment(text.data)) {
      if (segment.isWordLike === true) words += 1
    }
  }
  return words
}

/** How many Unicode code points `text` holds: a character outside the Basic Multilingual Plane is one. */
const codePointsIn = (text: string): number => {
  let count = 0
  for (const _ of text) count += 1
  return count
}

// The fallback a frame, a page of frames, a plugin, a video or a sound holds
// for a browser without them, which Chrome has and does not draw.
const fallbackNames: ReadonlySet<string> = new Set(["iframe", "noframes", "noembed", "video", "audio"])

// What a drawing or a formula holds and a browser does not draw where it
// sits: names and descriptions, metadata, a drawing's definitions, which it
// draws only where something refers to them, a `<use>` or a fill, a stroke,
// a marker, a clip or a mask, none of which this reads, and a formula's
// annotations, which it keeps beside what it draws. An HTML element of the
// same name is one HTML does not know, whose text a browser shows, but for
// `<title>`, which it hides.
const notDrawnNames: ReadonlySet<string> = new Set([
  "title",
  "desc",
  "metadata",
  "defs",
  "annotation",
  "annotation-xml"
])

// The elements that draw something of their own without text, which a body that draws only a frame holds none of.
const drawnWithoutText: ReadonlySet<string> = new Set([
  "img",
  "picture",
  "svg",
  "canvas",
  "math",
  "video",
  "audio",
  "object",
  "embed",
  "input",
  "button",
  "select",
  "textarea"
])

/**
 * Whether `body` draws nothing but one frame, as `PageSignals.onlyAFrame`
 * reads it, `drawn` being the text under it a browser draws. Its elements
 * are walked only for a body that draws no text, so a page with any is read
 * at no further cost.
 */
const drawsOnlyAFrame = (body: Element, drawn: ReadonlyArray<Text>): boolean => {
  if (drawn.some((text) => text.data.trim() !== "")) return false
  const elements = shownUnder(body).filter(isElement)
  return elements.filter((element) => element.localName === "iframe").length === 1 &&
    !elements.some((element) =>
      drawnWithoutText.has(element.localName) &&
      !(element.localName === "input" && element.getAttribute("type")?.toLowerCase() === "hidden")
    )
}

/** A page's title and the text under `root` that a browser draws, as `pageTextOf` reads them. */
interface PageText {
  /** The page's title: the first HTML `<title>` a browser that runs scripts has, wherever it sits. */
  readonly title: Element | undefined
  /** Whether that title has the `hidden` attribute or sits under an element that has it, when that is read. */
  readonly titleHidden: boolean
  /** The text nodes under `root` that a browser draws. */
  readonly drawn: ReadonlyArray<Text>
  /**
   * The text nodes under `root` whose words `PageSignals.words` counts: those
   * of `drawn`; the text of a drawing's `<defs>`, which a `<use>` may draw
   * elsewhere; and the text of an HTML `<title>` inside another element than
   * `<head>` or `<body>`, that element's own, which a browser shows.
   */
  readonly counted: ReadonlyArray<Text>
  /**
   * With `readsShown`, the text nodes a reader may be shown: those of
   * `drawn` that no element with the `hidden` attribute holds, and, on the
   * same terms, the text of a drawing's `<defs>`, which a `<use>` draws
   * elsewhere; otherwise none.
   */
  readonly shown: ReadonlyArray<Text>
}

/**
 * The page's title and the text nodes under `root` that a browser draws, in
 * document order: not a fallback (`fallbackNames`), nor what a drawing or a
 * formula holds and does not draw where it sits (`notDrawnNames`). With
 * `readsShown`, it also keeps apart the text a reader may be shown: what no
 * element with the `hidden` attribute holds, from `<html>` down, and the text
 * of a drawing's `<defs>`, which a `<use>` draws elsewhere and which `drawn`
 * leaves out; and it notes whether the title has the attribute or sits under
 * an element that has it. That reads an attribute of every element, which
 * linkedom makes slow on a large page, so it is asked for only where it is
 * needed. One walk over the document looks at each node once and knows each
 * element's place, as a parser placed it, so that it tells an HTML element
 * from a drawing's or a formula's of the same name, as the page's DOM does
 * not. Text under any other element is read as drawn, as a closed
 * `<details>`'s, or a `<canvas>`'s fallback.
 */
const pageTextOf = (
  document: Document,
  root: Node,
  { readsShown }: { readonly readsShown: boolean }
): PageText => {
  let title: Element | undefined
  let titleHidden = false
  const drawn: Array<Text> = []
  const counted: Array<Text> = []
  const shown: Array<Text> = []
  // Each node's place, whether it is under `root`, whether every element around it draws its children, the
  // same with a drawing's `<defs>` taken as drawn, and whether an element around it has the `hidden`
  // attribute. What is not drawn is still searched for the page's title, which a browser takes from anywhere
  // in its document.
  const pending: Array<{
    readonly node: Node
    readonly place: Place
    readonly underRoot: boolean
    readonly drawn: boolean
    readonly drawnOrDefined: boolean
    readonly hidden: boolean
  }> = childrenOf(document).toReversed().map((node) => ({
    node,
    place: "html",
    underRoot: false,
    drawn: true,
    drawnOrDefined: true,
    hidden: false
  }))
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, place } = entry
    const underRoot = entry.underRoot || node === root
    if (isText(node)) {
      if (underRoot && entry.drawn) drawn.push(node)
      if (underRoot && entry.drawnOrDefined) counted.push(node)
      if (readsShown && underRoot && entry.drawnOrDefined && !entry.hidden) shown.push(node)
      continue
    }
    // A template's content and a `<noscript>`'s are not in the document a browser that runs scripts builds.
    if (!isElement(node) || unshown.has(node.localName)) continue
    const html = isHtmlIn(node, place)
    const hidden = entry.hidden || (readsShown && node.hasAttribute("hidden"))
    if (html && node.localName === "title") {
      // The page's name, the first HTML `<title>` a browser that runs scripts has, wherever it sits; any other
      // HTML `<title>` it hides.
      if (title === undefined) {
        title = node
        titleHidden = hidden
      }
      // One inside another element than `<head>` or `<body>` is that element's own, as a feed's entry's, which
      // a browser shows and the Formats keep. An HTML parser gives a `<title>` text alone.
      if (underRoot && entry.drawnOrDefined && !isAPageTitle(node)) counted.push(...childrenOf(node).filter(isText))
      continue
    }
    const childrenDrawn = !(html ? fallbackNames.has(node.localName) : notDrawnNames.has(node.localName))
    const childrenDrawnOrDefined = childrenDrawn || (!html && node.localName === "defs")
    const within = placeWithin(node, html)
    for (const child of childrenOf(node).toReversed()) {
      pending.push({
        node: child,
        place: within,
        underRoot,
        drawn: entry.drawn && childrenDrawn,
        drawnOrDefined: entry.drawnOrDefined && childrenDrawnOrDefined,
        hidden
      })
    }
  }
  return { title, titleHidden, drawn, counted, shown }
}

/**
 * The characters of the text a page shows, as `PageSignals.characters`
 * counts them: its title's, and its body's that a browser draws.
 */
const charactersOf = ({ drawn, title }: PageText): number =>
  codePointsIn(collapseWhiteSpace([title?.textContent ?? "", ...drawn.map((node) => node.data)].join(" ")))

// Elements named for a CAPTCHA by an id, class or name, or a frame by its
// address, as the selectors below list them.
const namedForACaptcha = "[id*=captcha i], [class*=captcha i], [name*=captcha i], iframe[src*=captcha i]"

// A hidden form field is never something a person solves.
const notAHiddenField = ":not(input[type=hidden i])"

/**
 * The elements named for a CAPTCHA, as a CSS selector: an id, class or name
 * containing "captcha", in any case, or the address of a frame, or of an
 * element with an id, class or name, containing it; but not a hidden form
 * field. `PageSignals.captcha` reads a page's HTML with it.
 */
export const captchaSelector = `:is(${namedForACaptcha}, :is([id], [class], [name])[src*=captcha i])${notAHiddenField}`

/**
 * The elements named for a CAPTCHA whose drawn sizes a page's Verdict reads,
 * as a CSS selector: those `captchaSelector` matches outside the page's forms,
 * but for an element it matches by its address alone, which counts only as a
 * frame, or as a picture whose parent also holds a text field anywhere
 * inside it, in a label or a form among them, as a picture of letters to
 * type is shown.
 *
 * A CAPTCHA in a form is the form's own, a checkbox or a picture to read, and
 * the element named for it is often a wrapper as wide as the form, so its
 * size tells nothing. None laid over a page was seen inside one of its forms.
 * A form built without a `<form>` element is not left out, nor is a large
 * element outside any form whose class merely contains the word, such as a
 * page's wrapper.
 *
 * A picture's address may hold the word for another reason: a site may name
 * a post's picture after its title, as a slug, so that the picture of a post
 * about a CAPTCHA is drawn large in an ordinary page. A picture of letters to
 * type comes with the field to type them in, which such a post's picture
 * does not; one whose field is outside the picture's parent is not read
 * here.
 *
 * Here, beside `captchaSelector`, so that the Verdict and a script that waits
 * on a page read the one selector.
 */
export const drawnCaptchaSelector = `:is(${namedForACaptcha}, ` +
  ":has(input:is(:not([type]), [type=text i])) > img:is([id], [class], [name])[src*=captcha i])" +
  `${notAHiddenField}:not(form, form *)`

/**
 * A CAPTCHA drawn over at least this much of the viewport, in CSS pixels,
 * stands between a person and the page. The CAPTCHAs an ordinary page shows
 * are smaller in one of the two: a checkbox at most 304 by 78, its compact
 * form at most 164 by 144, and the badge of one that runs unseen 256 by 60.
 * One laid over the page, or served in its place, is drawn larger in both:
 * none seen narrower than 302 or lower than 95.
 */
export const drawnCaptchaAtLeast: { readonly width: number; readonly height: number } = { width: 200, height: 90 }

/**
 * A page with fewer links than this, as `PageSignals.links` counts them,
 * leads nowhere in its site. A site's own page leads on into the site
 * through its menus; a page served in its place offers a link or two, to the
 * home page or to the service that served it. Here, beside the CAPTCHA's,
 * so that the Verdict and a script that waits on a page read the one number.
 */
export const fewLinks = 10

// What a page served in place of a site's says of itself, in the words such
// pages use. Each phrase is general: none names a site or a vendor, and each
// is the plain way to say what the page does. English only: a check in another
// language is read by what it says of its visitor (`checkPhrasesInOtherLanguages`)
// or of its browser (`browserCheckPhrasesInOtherLanguages`), and a refusal in
// another language by the unusual traffic it names (`unusualTrafficNotice`).
const checkPhrases = new RegExp(
  "\\b(?:" + [
    "not a (?:ro)?bot",
    "(?:you are|you're)(?: a)? human",
    "human verification",
    "security verification",
    "security check",
    "checking (?:your|the) browser",
    "enable javascript and cookies"
  ].join("|") + ")\\b"
)

// Where a word starts and ends, in any script: `\b` reads ASCII letters alone.
const letterOrDigit = "[\\p{L}\\p{N}]"
const wordStart = `(?<!${letterOrDigit})`
const wordEnd = `(?!${letterOrDigit})`

// What a check says to its visitor in other languages than English, in lower
// case, with the ASCII apostrophe: that it is checking the visitor is not a
// robot or a bot, in common translations, as a check served in place of a
// site's page says it in the site's own language. Each addresses the visitor,
// "you are not a robot", "that you are not a robot", or, where a language
// leaves out the person, says it as a clause to be confirmed, as the
// Japanese "ロボットではないこと" and the Korean "로봇이 아님을". Not the first
// person, "I am not a robot", which names a series, a song or a form's own
// checkbox as often as a check; and not "no robot found", which a robot
// vacuum's help says of the device, as English leaves out "no robot". A
// general list in several languages, which names no site. Chinese, Japanese
// and Korean are read with letters beside them, since they set no space
// between words or join a word to the endings after it.
const checkPhrasesInOtherLanguages = new RegExp(
  [
    // Russian and Ukrainian: "что вы не робот", "ви не робот".
    "(?:вы|ты|ви) не (?:ро)?бот",
    // German: "dass Sie kein Roboter sind", "dass du kein Bot bist".
    "(?:sie|du) kein (?:roboter|bot) (?:sind|bist)",
    // French: "que vous n'êtes pas un robot".
    "(?:vous n'êtes|tu n'es) pas un (?:ro)?bot",
    // Spanish: "que no eres un robot", "que no es un robot".
    "que no (?:eres|es) un (?:ro)?bot",
    // Portuguese: "que você não é um robô", "que não és um robô".
    "(?:você|que) não (?:é|és) um (?:robô|robo|bot)",
    // Italian: "che non sei un robot", "di non essere un robot".
    "(?:non sei|di non essere) un (?:ro)?bot",
    // Polish: "że nie jesteś robotem".
    "nie jesteś (?:robotem|botem)",
    // Turkish: "robot olmadığınızı", "robot değilsiniz". In capitals, Turkish
    // writes the dotless ı as I, which reads in lower case as "i".
    "(?:robot|bot) (?:olmad[ıi]ğ[ıi]n[ıi]z[ıi]|değilsiniz)"
  ].map((phrase) => `${wordStart}(?:${phrase})${wordEnd}`).concat([
    "(?:您|你)(?:不是|并非|並非)(?:机器人|機器人)",
    "ロボットで(?:は)?ないこと",
    "로봇이 아(?:님을|닌지)"
  ]).join("|"),
  "u"
)

// What a check says it does while it runs, in the languages above, in lower
// case: that it is checking its visitor's browser, as "checking your browser"
// (`checkPhrases`) says in English. Each is said as a verb at work, "мы
// проверяем браузер", or as the noun such a check names itself with,
// "проверка браузера", which these languages say where English says
// "checking". Not what a page asks its visitor to do, as "проверьте браузер",
// "Überprüfen Sie Ihren Browser" or "请检查您的浏览器", which a notice that a
// browser is out of date says. Chinese, Japanese and Korean are read with
// letters beside them, as above.
const browserCheckPhrasesInOtherLanguages = new RegExp(
  [
    // Russian and Ukrainian: "проверяем браузер", "проверка вашего браузера", "перевіряємо ваш браузер".
    "(?:проверяем|проверка|перевіряємо|перевірка) (?:(?:ваш|вашего|твой|твоего|вашого|твій|твого) )?браузера?",
    // German: "Ihr Browser wird überprüft", "Überprüfung Ihres Browsers", "wir überprüfen Ihren Browser".
    "browser wird (?:überprüft|geprüft)",
    "(?:überprüfung|prüfung) (?:ihres|deines|des) browsers",
    "(?:überprüfen|prüfen) (?:ihren|deinen|den) browser",
    // French: "vérification de votre navigateur", "nous vérifions votre navigateur".
    "(?:vérification|vérifions) (?:de votre|de ton|du|votre|ton|le) navigateur",
    // Spanish: "verificando tu navegador", "comprobando el navegador", "verificación del navegador".
    "(?:verificando|comprobando) (?:tu|su|el) navegador",
    "(?:verificación|comprobación) (?:de tu|de su|del) navegador",
    // Portuguese: "verificando seu navegador", "a verificar o seu navegador", "verificação do navegador".
    "(?:verificando|a verificar) (?:o )?(?:seu |teu )?navegador",
    "verificação (?:do|do seu|do teu|de seu) navegador",
    // Italian: "verifica del browser", "stiamo verificando il tuo browser".
    "(?:verifica|controllo) del (?:tuo )?browser",
    "(?:verificando|controllando) il (?:tuo )?browser",
    // Polish: "sprawdzanie przeglądarki", "sprawdzamy twoją przeglądarkę".
    "(?:sprawdzanie|weryfikacja) (?:twojej )?przeglądarki",
    "sprawdzamy (?:twoją )?przeglądarkę",
    // Turkish: "tarayıcınız kontrol ediliyor", "tarayıcınızı kontrol ediyoruz", "tarayıcı kontrolü". In capitals,
    // the dotless ı reads in lower case as "i".
    "taray[ıi]c[ıi](?:n[ıi]z)? (?:kontrol ediliyor|doğrulan[ıi]yor)",
    "taray[ıi]c[ıi]n[ıi]z[ıi] (?:kontrol ediyoruz|doğruluyoruz)",
    "taray[ıi]c[ıi] kontrolü"
  ].map((phrase) => `${wordStart}(?:${phrase})${wordEnd}`).concat([
    "正在(?:检查|檢查|验证|驗證)(?:您的|你的)?(?:浏览器|瀏覽器)",
    "ブラウザー?(?:を|の)(?:確認|チェック)(?:して(?:い)?ます|中)",
    "브라우저(?:를)? 확인(?:하는 중|하고 있| 중)"
  ]).join("|"),
  "u"
)

// A word that makes a heading that asks a question speak of what to do if the
// visitor is not a robot, as a help page's "Что делать, если вы не робот?"
// does, in the languages above: "if" or "in case". A check's own instruction
// says "if" too, as "Klicken Sie auf Weiter, wenn Sie kein Roboter sind", but
// asks nothing. The French "si" and the Portuguese and
// Italian "se" count only right before the visitor or the claim, as "si
// vous", "se você" and "se non", since elsewhere they are also pronouns or
// "yes". Not "whether", as the German "ob": a check says it checks whether
// its visitor is a person.
const conditionalInOtherLanguages = new RegExp(
  ["если", "якщо", "wenn", "falls", "jeśli", "jeżeli", "si(?= (?:vous|tu) )", "se(?= (?:você|non) )"]
    .map((word) => `${wordStart}${word}${wordEnd}`)
    .concat(["如果", "もし", "만약"])
    .join("|"),
  "u"
)

// A space between two letters of Chinese or Japanese, which set no space
// between words: one that joining a page's text nodes put where inline
// markup, as `<strong>`, splits a phrase. Korean keeps its spaces, which it
// writes between words, so a page whose text names a robot in Korean,
// "로봇", has its title and headings read whatever its text says.
const spaceBetweenWordsWithoutSpaces =
  /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu

/**
 * `text`, in lower case and with each run of white space as one, as the
 * phrases in other languages are read: a capital dotted I, which JavaScript
 * writes in lower case as "i" and a combining dot, as "i", so that a Turkish
 * heading in capitals, "ROBOT DEĞİLSİNİZ", says it too; and with no space
 * between two letters of Chinese or Japanese (`spaceBetweenWordsWithoutSpaces`).
 */
const readInOtherLanguages = (text: string): string =>
  text.replaceAll("i\u0307", "i").replaceAll(spaceBetweenWordsWithoutSpaces, "")

// A quotation, between the marks the languages above quote with, as a search
// that found nothing for some words quotes them: "По запросу «вы не робот»
// ничего не найдено". Not the straight single mark, which the languages above
// also write as an apostrophe, as French "n'êtes" does. A run of straight
// double marks is read as one, as a search quotes again a query its visitor
// quoted: `""вы не робот""`.
const quotation = /«[^»]*»|‹[^›]*›|“[^”]*”|‘[^’]*’|„[^“”]*[“”]|‚[^‘’]*[‘’]|"[^"]*"|「[^」]*」|『[^』]*』/gu

// A quotation between straight single marks, as a search quotes its query,
// "По запросу 'проверка браузера' ничего не найдено": a mark with no letter
// or digit before it, up to one with none after it. A mark between two
// letters inside, as French "n'êtes", is an apostrophe, which neither opens
// nor closes one.
const straightSingleQuotation = /(?<![\p{L}\p{N}])'(?:[^']|(?<=\p{L})'(?=\p{L}))*'(?![\p{L}\p{N}])/gu

/**
 * `text` in lower case, read as `readInOtherLanguages` reads text, with its
 * quotations (`quotation`, `straightSingleQuotation`) set aside: what it says itself, not what it
 * quotes, as a search that found nothing quotes its query. A typographic
 * apostrophe between two letters, as in "n’êtes" or "l’aide", reads as the
 * ASCII one before quotations are set aside, so that it closes no "‘"; any
 * other "’" reads so only once they are.
 */
const unquotedIn = (text: string): string =>
  readInOtherLanguages(collapseWhiteSpace(text.normalize("NFKC").toLowerCase()))
    .replaceAll(/(?<=\p{L})\u2019(?=\p{L})/gu, "'")
    .replaceAll(/"+/g, "\"")
    .replaceAll(quotation, " ")
    .replaceAll(straightSingleQuotation, " ")
    .replaceAll("\u2019", "'")

/**
 * Whether `text`, a title's or a heading's, says outside its quotations
 * (`unquotedIn`) that the visitor is not a robot or a bot, in another
 * language than English (`checkPhrasesInOtherLanguages`), unless it asks a
 * question with a conditional word before (`conditionalInOtherLanguages`).
 */
const claimsNotARobotIn = (text: string): boolean => {
  const read = unquotedIn(text)
  const claim = read.search(checkPhrasesInOtherLanguages)
  if (claim === -1) return false
  const condition = read.search(conditionalInOtherLanguages)
  return condition === -1 || condition > claim || !/[?？]\s*$/u.test(read)
}

/**
 * The text of `heading` a reader is shown as it says something itself, from
 * the text nodes `unhiddenTextsUnder` gives, but for what a `<q>` quotes:
 * joined as a browser draws them, with nothing between two that inline
 * markup splits, as `l’<em>aide</em>` or `아님</strong>을`, and a space for
 * a line break or a block (`breaksALine`).
 */
const headingTextOf = (heading: Element): string =>
  descendantsOf(
    heading,
    (node) =>
      (isElement(node) && (unshown.has(node.localName) || node.localName === "q")) || isUnseen(node) ||
      inAFallback(node)
  ).map((node) => isText(node) ? node.data : isElement(node) && breaksALine.has(node.localName) ? " " : "").join("")

// The elements that start a line of their own inside a heading: a line break,
// and the blocks a heading may hold, as a `role="heading"` element's `<div>`s.
const breaksALine: ReadonlySet<string> = new Set(["br", "div", "p", "li", "section", "header"])

/**
 * Whether `heading` is in a form with two fields or more to type in
 * (`typingFieldSelector`), as a contact form's own verification step is,
 * whose form asks for the sender's address and message. A check served in
 * place of the page asks for one answer at most, as an arithmetic one.
 */
const inAFormToFillIn = (heading: Element): boolean =>
  (heading.closest("form")?.querySelectorAll(typingFieldSelector).length ?? 0) >= 2

/**
 * Whether a page, whose shown elements are `elements` and whose title's text
 * nodes are `title`, names itself a check in another language than English,
 * as `PageSignals.namesACheck` reads it: its title, or a heading outside
 * elements with the `hidden` attribute and outside a form to fill in
 * (`inAFormToFillIn`), says outside its quotations that the visitor is not a
 * robot or a bot (`claimsNotARobotIn`). `text` is the page's
 * whole text as `statedTextOf` reads it, which holds every heading's and the
 * title's words, and `inOtherLanguages` the same as `readInOtherLanguages`
 * reads it, so a page whose text holds no such phrase, its quotations and
 * all, is read no further.
 */
const namesACheckInOtherLanguages = (
  inOtherLanguages: string,
  text: string,
  elements: ReadonlyArray<Element>,
  title: ReadonlyArray<Text>
): boolean =>
  (checkPhrasesInOtherLanguages.test(inOtherLanguages) || text.includes("로봇")) &&
  (claimsNotARobotIn(title.map((node) => node.data).join("")) ||
    elements.some((element) =>
      element.matches(headingSelector) && element.closest("[hidden]") === null &&
      !inAFormToFillIn(element) &&
      claimsNotARobotIn(headingTextOf(element))
    ))

// A check that asks a person to hold a button down, as a program clicking it
// would not, often in the site's own words: "press and hold the button
// below". The words alone say only what to do, as a device's help page says
// them of its power button, so they name a check only on a page that also
// says, anywhere, "a human", or denies a robot or a bot, as such a check says
// of its visitor ("show a human is here", "we serve people, not robots", "no
// bots allowed"). Not the bare word "human", which a keyboard's pairing
// help says of "Human Interface Devices"; nor the bare word "robot", nor "no
// robot", which a robot vacuum's help page says of the device ("no robot
// found"); and so not "no bot" either, which `\b` would find in "no botão",
// "on the button" in Portuguese. `\b` reads a word's edge against ASCII
// letters, digits and "_" alone, and is kept: a language written without
// spaces, as Japanese, sets an English word right against its own letters,
// where an edge against every script's letters would find none.
const holdPhrase = /\bpress[- ](?:and|&)[- ]hold\b/
const humanOrNoBot = /\b(?:a human|not (?:an? )?(?:ro)?bots?|no (?:ro)?bots)\b/
const protectionPhrase = /\bpowered and protected by\b/
// The site saying it took its visitor for a bot, in its own voice: "made us
// think", "we think", "our system thinks". A page served in place of the
// site's says it at whatever length it explains why, so that the Verdict reads
// such a page that leads nowhere as a block, however many words it has
// (`suspectsABotIn` says where it is not read).
const botSuspicionPhrase =
  /\b(?:made us|we|our (?:systems?|site|website)) (?:think|thinks|thought)(?: that)? you(?: are| were|'re) a (?:ro)?bot\b/g
// The same, for one test of a whole text, which keeps no place between calls.
const botSuspicionAnywhere = new RegExp(botSuspicionPhrase.source)

// A word that makes a sentence speak of what a site might think or would do.
const conditional = /\b(?:if|when|whenever|unless|whether)\b/

// Where a sentence ends: at ".", "!" or "?" and white space before a capital
// letter, so that an abbreviation such as "e.g." inside one ends none. One
// mark at a time, so that a run of them is tried once each: "?!" ends its
// sentence at its last.
const sentenceEnd = /[.!?]\s+(?=\p{Lu})/u

/**
 * A reader of the quotation marks of one sentence, which reads `text` one
 * character at a time from `from` to `to`, each call going on from where
 * the last one stopped, and answers whether a quotation is open at `to`: a
 * curly quotation mark opened and not closed, an odd count of straight
 * double ones, or a straight single one at the sentence's start or after
 * white space that no later straight single one has closed, one followed
 * by white space, ",", ".", ";", ":", "!" or "?", or ending the sentence. A
 * curly apostrophe, "’", closes a curly single quotation as its closing
 * mark does, since the two are one character.
 */
const quotationReader = () => {
  let curly = false
  let curlySingle = false
  let straight = false
  let straightSingle = false
  return (text: string, from: number, to: number): boolean => {
    for (let at = from; at < to; at++) {
      const character = text[at]
      if (character === "\u201c") curly = true
      else if (character === "\u201d") curly = false
      else if (character === "\u2018") curlySingle = true
      else if (character === "\u2019") curlySingle = false
      else if (character === "\"") straight = !straight
      else if (character === "'") {
        if (at === 0 || text[at - 1] === " ") straightSingle = true
        else if (at + 1 === text.length || /[\s,.;:!?]/.test(text[at + 1] ?? "")) straightSingle = false
      }
    }
    return curly || curlySingle || straight || straightSingle
  }
}

/**
 * Whether one of `texts`, the text nodes a page shows (`shownTextsOf`),
 * says the site took its visitor for a bot. Each node is read apart, so that
 * a title does not run on into the text after it, and sentence by sentence.
 * The phrase is not read after a conditional earlier in its sentence, which
 * speaks of what a site might think or would do, as "if, for example, we
 * think you are a bot"; nor after a quotation mark earlier in its sentence,
 * in the same text node, that no mark has closed before it, as a page
 * quoting such a notice; nor in "we don't think". A quotation that opened in
 * an earlier sentence or another element, as HTML's `<q>`, is read as any
 * other text. Each sentence is read in one pass, so the time grows with the
 * text's length; `signalsOf` reads the nodes only when the page's whole text
 * holds the phrase somewhere.
 */
const suspectsABotIn = (texts: ReadonlyArray<Text>): boolean =>
  texts.some((node) =>
    node.data.normalize("NFKC").split(sentenceEnd).some((sentence) => {
      const lower = sentence.toLowerCase().replaceAll(/\s+/g, " ")
      const firstConditional = lower.search(conditional)
      const quoted = quotationReader()
      let from = 0
      // The phrase is matched in a copy whose curly apostrophes are ASCII,
      // one character for one, so that its places are `lower`'s too.
      for (const match of lower.replaceAll(/[\u2018\u2019]/g, "'").matchAll(botSuspicionPhrase)) {
        const inQuotation = quoted(lower, from, match.index)
        from = match.index
        if (!inQuotation && (firstConditional === -1 || firstConditional > match.index)) return true
      }
      return false
    })
  )

const refusalPhrases = new RegExp(
  "\\b(?:" + [
    "access (?:to (?:this|the) (?:page|site|website) )?(?:is |was |has been )?denied",
    "(?:you have|you've|has) been blocked",
    "request (?:was )?blocked",
    "unusual (?:activity|traffic)",
    "automated (?:traffic|access|requests|queries)",
    "access (?:has been )?restricted",
    "is restricted",
    "forbidden"
  ].join("|") + ")\\b"
)

// What a refusal says of what it saw, in lower case: unusual behavior the
// site detected or noticed, in English, and unusual traffic or activity in
// common translations in the languages `checkPhrasesInOtherLanguages` reads.
// A general list, which names no site. Chinese, Japanese and Korean are read
// with letters beside them, as there. On their own these words name a road's
// traffic, a pet's behavior or a monitor's report as often, so a notice
// names them beside its visitor's network or device (`visitorsNetwork`).
const unusualTrafficPhrases = [
  // English: "we've detected unusual behavior", "we noticed some unusual behaviour".
  "(?:detected|noticed) (?:some )?unusual behaviou?r",
  // Russian and Ukrainian: "необычный трафик", "необычная активность", "незвичний трафік".
  "(?:необычн|незвичн|незвичайн)\\p{L}* (?:трафик|трафік|активност|активніст)\\p{L}*",
  // German: "ungewöhnlichen Datenverkehr", "ungewöhnliche Aktivitäten".
  "ungewöhnlich\\p{L}* (?:datenverkehr|traffic|aktivität)\\p{L}*",
  // French: "trafic inhabituel", "activité inhabituelle".
  "(?:trafic|activité)s? inhabituel(?:le)?s?",
  // Spanish: "tráfico inusual", "actividad inusual".
  "(?:tráfico|actividad)(?:es)? inusual(?:es)?",
  // Portuguese: "tráfego incomum", "atividade incomum".
  "(?:tráfego|atividade)s? incomu(?:m|ns)",
  // Italian: "traffico insolito", "attività insolita".
  "(?:traffico|attività) insolit[oaie]",
  // Polish: "nietypowy ruch", "nietypową aktywność".
  "nietypow\\p{L}* (?:ruch|aktywnoś)\\p{L}*",
  // Turkish: "olağan dışı trafik", "olağandışı etkinlik". In capitals, the dotless ı reads in lower case as "i".
  "olağan ?d[ıi]ş[ıi] (?:trafik|etkinlik|aktivite)\\p{L}*"
].map((phrase) => `${wordStart}(?:${phrase})${wordEnd}`).concat([
  "(?:异常|異常)(?:流量|活动|活動)",
  "(?:通常と異なる|異常な)(?:トラフィック|アクティビティ)",
  "비정상적인 (?:트래픽|활동)"
]).join("|")

// The visitor's own network, computer, browser, device, address or
// connection, in the same languages: "your network", "из вашей сети", "aus
// Ihrem Netzwerk", "de votre réseau", "ağınızdan", "您的网络", "お使いのネットワーク".
// Korean leaves the visitor out, "네트워크에서", so its words stand alone.
const visitorsNetwork = [
  "your (?:computer )?(?:network|browser|computer|device|connection|ip)",
  "ваш\\p{L}* (?:сет|компьютер|браузер|устройств|ip|адрес|подключени)\\p{L}*",
  "ваш\\p{L}* (?:мереж|комп'ютер|браузер|пристро|ip|адрес|з'єднанн)\\p{L}*",
  "(?:ihr|dein)\\p{L}* (?:computer)?(?:netzwerk|computer|browser|gerät|ip|verbindung|internetverbindung)\\p{L}*",
  "(?:votre|ton|ta) (?:réseau|ordinateur|navigateur|appareil|adresse|connexion)",
  "(?:tu|su) (?:red|ordenador|computadora|navegador|dispositivo|dirección|conexión)",
  "(?:sua|seu|tua|teu) (?:rede|computador|navegador|dispositivo|endereço|conexão|ligação)",
  "(?:tua|tuo|vostra|vostro) (?:rete|computer|browser|dispositivo|indirizzo|connessione)",
  "(?:twoj|twój|twoi)\\p{L}* (?:sie|komputer|przeglądark|urządzeni|adres|połączeni)\\p{L}*",
  "(?:ağ|bilgisayar|taray[ıi]c[ıi]|cihaz|bağlant[ıi])[ıi]?n[ıi]z\\p{L}*",
  "ip adresiniz\\p{L}*"
].map((phrase) => `${wordStart}(?:${phrase})${wordEnd}`).concat([
  "(?:您|你)的?(?:计算机|電腦|电脑)?(?:网络|網路|網絡|计算机|電腦|电脑|浏览器|瀏覽器|设备|裝置|ip)",
  "(?:お使いの|ご利用の|あなたの)(?:ネットワーク|コンピュータ|ブラウザ|デバイス|ip)",
  "(?:네트워크|컴퓨터|브라우저|기기)"
]).join("|")

// Either, for the one read of a page's whole text that passes over pages with
// none of these words.
const unusualTrafficAnywhere = new RegExp(unusualTrafficPhrases, "u")
const visitorsNetworkAnywhere = new RegExp(visitorsNetwork, "u")

// A sentence that says no such thing was seen, as a network's report does,
// "Aucun trafic inhabituel sur votre réseau", "No unusual traffic was
// detected on your network": a word that negates, in English and the
// languages above, and the negating endings of Turkish, Chinese, Japanese and
// Korean, which come after the verb. English's "n't" counts, as "haven't".
// Spanish "no" counts only before a verb, as "no se detectó", "no hemos
// detectado" or "no detecta", since Portuguese writes "no seu computador" for "on your
// computer".
const negation = new RegExp(
  [
    "not|never|none|without|\\p{L}+n't",
    "aucun\\p{L}*|pas|sans|jamais",
    "ningún|ninguna|ninguno|sin|nunca|no (?:se|hemos|ha|han|hay|fue|fueron|detect\\p{L}*|registr\\p{L}*|encontr\\p{L}*|observ\\p{L}*)",
    "nenhum\\p{L}*|não|sem",
    "nessun\\p{L}*|non|senza",
    "kein\\p{L}*|nicht|ohne|nie",
    "нет|не|ни|никак\\p{L}*|без|немає|жодн\\p{L}*",
    "brak|nie|żadn\\p{L}*|bez|nigdy",
    "yok|hiç\\p{L}*|\\p{L}+m[ae]d[ıi]"
  ].map((words) => `${wordStart}(?:${words})${wordEnd}`).concat([
    // French "n'", as "n'a été détecté", runs on into its verb.
    `${wordStart}n'`,
    "没有|沒有|未|无|無",
    "ありません|ない|ませ",
    "없|않"
  ]).join("|"),
  "u"
)

// Where a sentence ends inside one line: at ".", "!" or "?" before white
// space, the line's end, or a letter of Chinese, Japanese or Korean, which
// set no space after one, so that the dots of an address, "192.0.2.20", end
// none; and at the full-width marks Chinese and Japanese end one with, which
// the page's text, read in its compatibility form, may hold as "!" or "?".
const sentenceEndInABlock =
  /[.!?](?=\s|$|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])|[。！？]/u

/**
 * Whether `block`, one block of text a reader sees (`seenBlocksOf`), holds a
 * notice of unusual traffic: outside its quotations (`unquotedIn`), set aside
 * across its lines, one sentence of one line of it names unusual behavior or traffic (`unusualTrafficPhrases`)
 * and the visitor's own network or device (`visitorsNetwork`), and negates
 * nothing (`negation`), as "We've detected unusual behavior on either your
 * network or your browser" or "Ağınızdan olağan dışı trafik tespit ettik".
 */
const holdsAnUnusualTrafficNotice = (block: string): boolean =>
  unquotedIn(block).split(lineBreak).flatMap((line) => line.split(sentenceEndInABlock)).some((sentence) =>
    unusualTrafficAnywhere.test(sentence) && visitorsNetworkAnywhere.test(sentence) && !negation.test(sentence)
  )

// Where a block's text breaks a line: `seenBlocksOf` writes `lineMark` there,
// a character of Unicode's private use area, which no page's text holds as
// words, and which reading the text as `unquotedIn` does keeps, so that a
// quotation is set aside across lines before the lines are told apart.
const lineMark = "\uE000"
const lineBreak = /\s*\uE000\s*/gu

/**
 * Whether `block`, one block of text a reader sees (`seenBlocksOf`), says
 * outside its quotations (`unquotedIn`) that it is checking its visitor's
 * browser (`browserCheckPhrasesInOtherLanguages`), read across its line
 * breaks, as a heading broken in two, "Проверяем<br>браузер", draws it.
 */
const holdsABrowserCheck = (block: string): boolean =>
  browserCheckPhrasesInOtherLanguages.test(unquotedIn(block).replaceAll(lineBreak, " "))

// The elements a browser lays out as blocks of their own, each starting on a
// line of its own: text in two of them, as two cards' headings, is not one
// sentence.
const blockNames: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "html",
  "legend",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul"
])

/** Whether `node` is what a `<details>` left closed, without `open`, keeps folded: a child of it but its `<summary>`. */
const isFolded = (node: Node): boolean => {
  const parent = node.parentNode
  return parent !== null && isElement(parent) && parent.localName === "details" && !parent.hasAttribute("open") &&
    !(isElement(node) && node.localName === "summary")
}

/**
 * Whether a reader does not see `node`, nor anything inside it: an element
 * with the `hidden` attribute, a `<dialog>` left closed, without `open`, one
 * an inline style hides (`isHiddenByStyle`), or what a closed `<details>`
 * folds (`isFolded`).
 */
const isUnseen = (node: Node): boolean =>
  isFolded(node) ||
  (isElement(node) &&
    (node.hasAttribute("hidden") || (node.localName === "dialog" && !node.hasAttribute("open")) ||
      isHiddenByStyle(node)))

/** Whether a reader sees `element`: neither it nor an element around it is unseen (`isUnseen`). */
const isSeen = (element: Element): boolean => {
  for (let at: Node | null = element; at !== null && isElement(at); at = at.parentNode) {
    if (isUnseen(at)) return false
  }
  return true
}

/** The block element `node` is laid out in (`blockNames`), or none. */
const blockAround = (node: Node): Node | null => {
  let at = node.parentNode
  while (at !== null && isElement(at) && !blockNames.has(at.localName)) at = at.parentNode
  return at
}

/**
 * The blocks of text a reader sees on a page whose body is `body` and whose
 * title's text nodes are `title`: the title, then the text of each block
 * element (`blockNames`), in document order, its text nodes joined with a
 * space, so that a phrase inline markup splits is read whole and two blocks'
 * words never run together; a `<br>` or an `<hr>`, and a line break inside
 * a `<pre>`, break a line, where `lineMark` marks it. Text a reader does not see (`isUnseen`) is left
 * out, as is what a page never shows and a fallback holds, as for
 * `characters`, and what a `<q>` quotes.
 */
const seenBlocksOf = (body: Node, title: ReadonlyArray<Text>): Array<string> => {
  const blocks = [title.map((node) => node.data).join("")]
  let block: Node | null | undefined
  let texts: Array<string> = []
  const nodes = descendantsOf(
    body,
    (node) =>
      (isElement(node) && (unshown.has(node.localName) || node.localName === "q")) || inAFallback(node) ||
      isUnseen(node)
  )
  for (const node of nodes) {
    // A line break, or a rule, breaks a line: "Votre réseau<br>Trafic inhabituel : 0" is two lines of one block.
    if (isElement(node) && (node.localName === "br" || node.localName === "hr")) {
      texts.push(lineMark)
      continue
    }
    if (!isText(node)) continue
    const around = blockAround(node)
    if (around !== block) {
      if (texts.length > 0) blocks.push(texts.join(" "))
      texts = []
      block = around
    }
    // A preformatted block keeps its line breaks as it draws them.
    texts.push((node.parentElement?.closest("pre") ?? null) === null ? node.data : node.data.replaceAll("\n", lineMark))
  }
  if (texts.length > 0) blocks.push(texts.join(" "))
  return blocks
}

// The fields with which a form asks its visitor for something of their own,
// which a CAPTCHA's form never asks for: an address, a password, a telephone
// number, a link or a message, by the field's type, by what it asks a browser
// to fill in (`autocomplete`), or by a name that holds "email".
const ownAnswerSelector = "input[type=email i], input[type=password i], input[type=tel i], input[type=url i], " +
  "input[autocomplete~=email i], input[autocomplete~=tel i], input[autocomplete~=url i], input[name*=email i], textarea"

/**
 * Whether `heading` is in a form that asks for more than a CAPTCHA's answer:
 * one with two fields or more to type in (`inAFormToFillIn`), or one that
 * asks for an address, a password, a telephone number, a link or a message
 * (`ownAnswerSelector`) in a field a reader sees (`isSeen`), as a
 * newsletter's sign-up or a feedback form does, whose own step a heading in
 * it names. A CAPTCHA's widget may keep its answer in a hidden field. A CAPTCHA's form asks for one answer
 * at most, typed characters or none.
 */
const inAFormThatAsksForMore = (heading: Element): boolean =>
  inAFormToFillIn(heading) || [...(heading.closest("form")?.querySelectorAll(ownAnswerSelector) ?? [])].some(isSeen)

// A word of a title that names a CAPTCHA: one that ends in "captcha", as
// "Captcha" or "ImageCaptcha" do, with no letter or digit after it,
// so not "Captchas".
const captchaWord = /captcha(?![\p{L}\p{N}])/u

// What a CAPTCHA's heading says to its visitor in English: that it checks the
// visitor is a person, addressing the visitor, "Let's confirm you are human",
// "Verify you are not a robot", or that it is checking the visitor's
// browser. Not the names `checkPhrases` also reads, "human verification",
// "security verification" or "security check", which a guide to setting up
// a CAPTCHA heads itself with, "Human verification settings".
const checkAddressingTheVisitor =
  /\b(?:not a (?:ro)?bot|(?:you are|you're)(?: a)? human|checking (?:your|the) browser)\b/

// A heading that asks, or says how to do something, as a help page heads
// itself: one that holds a question mark, "?", "？" or Spanish's opening
// "¿"; one that starts with a word for "how", "what", "why", "when", "where",
// "which" or "who", in English and the languages above, as "How to verify
// you are human", "Как пройти проверку" or "如何证明您不是机器人"; and one that
// ends with a word for "how to" or "the way to", as Japanese and Korean put
// it last, "ロボットではないことを確認する方法", "로봇이 아님을 확인하는 방법", or
// puts it before a subtitle, after a colon, a dash, a bar or a bracket,
// "로봇이 아님을 확인하는 방법: 문제 해결".
const askingHeading = new RegExp(
  "[?？¿]|^(?:" + [
    "how|what|why|when|where|which|who",
    "как|что|почему|зачем|когда|где",
    "як|що|чому|навіщо|коли|де",
    "wie|was|warum|wieso|weshalb|wann|wo",
    "comment|que|quoi|pourquoi|quand|où",
    "cómo|qué|por qué|cuándo|dónde",
    "como|o que|por que|porque|quando|onde",
    "come|cosa|perché|dove",
    "jak|co|dlaczego|kiedy|gdzie",
    "nasıl|neden|niçin|ne zaman|nerede"
  ].join("|") + `)${wordEnd}|^(?:如何|怎么|怎樣|怎样|为什么|為什麼|什么|什麼|どう|なぜ|어떻게|왜)` +
    "|(?:方法|やり方|手順|방법|하는 법)(?=\\s*(?:$|[:：\\-–—|(（「『【]))",
  "u"
)

/**
 * Whether `heading`, a heading's text as `headingTextOf` reads it, says
 * outside its quotations (`unquotedIn`) that it checks its visitor,
 * addressing the visitor, and neither asks nor says how (`askingHeading`) in
 * any of its parts (`headingPartSeparator`), as a help page heads itself: in English as `checkAddressingTheVisitor` reads
 * it, or in another language as it claims the visitor is not a robot
 * (`claimsNotARobotIn`).
 */
const headingNamesACheck = (heading: string): boolean => {
  const read = unquotedIn(heading).trim()
  return !read.split(headingPartSeparator).some((part) => askingHeading.test(part.trim())) &&
    (checkAddressingTheVisitor.test(read) || claimsNotARobotIn(heading))
}

// What separates a heading's parts, as a topic from a question, or a question
// from its subtitle: "Troubleshooting: How to verify you are human",
// "…確認する方法【画像が表示されない場合】". A colon, a bar or an opening bracket,
// however spaced, or a dash with a space on each side.
const headingPartSeparator = /\s+[-–—]\s+|\s*[:：|(（「『【]\s*/u

/**
 * Whether a page, whose title's text, as `statedTextOf` reads it, is `title`
 * and whose shown elements are `elements`, in document order, is headed as a
 * CAPTCHA, as `PageSignals.headedAsACaptcha` reads it: its title holds a word
 * that names one (`captchaWord`), and the first heading a reader sees
 * (`isSeen`), outside a form that asks for more than a CAPTCHA's answer
 * (`inAFormThatAsksForMore`), whose heading names a step of that form, says
 * it checks its visitor (`headingNamesACheck`).
 */
const headedAsACaptchaIn = (title: string, elements: ReadonlyArray<Element>): boolean => {
  if (!captchaWord.test(title)) return false
  const heading = elements.find((element) =>
    element.matches(headingSelector) && isSeen(element) && !inAFormThatAsksForMore(element)
  )
  return heading !== undefined && headingNamesACheck(headingTextOf(heading))
}

// What separates a title's parts, as a page's name from its site's: a dash
// or a dot with a space on each side, or a pipe, however it is spaced. Not a
// colon, after which a title goes on to say what the page is about.
const titleSeparator = /\s+[-\u2013\u2014\u00b7\u2022]\s+|\s*\|\s*/u

// A part of a title that refuses the request for the page it names, the
// whole part: access denied, restricted or forbidden, the visitor or the
// request blocked, or the status, "Forbidden" or "403 Forbidden", "Error"
// before it or not; a clause before it that ends in a comma or a colon, as
// "Sorry," or "Error:", and an exclamation mark or a full stop after it, or
// not. Not such words inside a longer name, as a report on denied access, on
// forbidden requests or on 403 Forbidden responses is titled, nor traffic or
// what else is restricted, which a site's own pages name.
const titleRefusal = new RegExp(
  "^(?:[^,:]*[,:] )?(?:" + [
    "access (?:to (?:this|the) (?:page|site|website) )?(?:is |was |has been )?(?:denied|restricted|forbidden)",
    "(?:you have|you've|has) been blocked",
    "(?:the |your )?request (?:was |has been )?blocked",
    "(?:error )?(?:403 )?forbidden"
  ].join("|") + ")[.!]*$",
  "u"
)

/** Whether a part of `title`, read as `statedTextOf` reads text, is a refusal of the request (`titleRefusal`). */
const refusesAccess = (title: string): boolean =>
  title.split(titleSeparator).some((part) => titleRefusal.test(part.trim()))

// What separates a title's parts when it names signing in: the separators
// above, and a colon, after which a site's name gives way to the page's own,
// as in "Example: Log In or Sign Up".
const titleSeparatorOrColon = new RegExp(`${titleSeparator.source}|:\\s*`, "u")

// Words for signing in, as a title written in lower case says them: in
// English, "log in", "sign in", "log on" and "sign on", apart, with a hyphen
// or run together, the hyphen ASCII's or the typographic one, U+2010, as which
// `statedTextOf` reads a nonbreaking one, U+2011; and common translations. Each is a word of its own, with
// no letter or digit beside it. A general list in several languages, which
// names no site.
const signInWords = [
  "(?:log|sign)[-\u2010 ]?(?:in|on)",
  "anmelden",
  "connexion",
  "se connecter",
  "iniciar sesión",
  "entrar",
  "accedi",
  "inloggen",
  "zaloguj(?: się)?",
  "войти",
  "вход"
].join("|")
// The same in Chinese, Japanese and Korean, read with letters beside them:
// Chinese and Japanese set no space between words, and Korean joins a word
// to the endings after it, as "로그인하기".
const signInWordsWithoutSpaces = ["登录", "登入", "登錄", "ログイン", "로그인"].join("|")

// A part of a title that starts or ends with words for signing in, with an
// exclamation mark or a full stop after them or not. A part that only holds
// them, as "How to log in to your router", is about signing in, not a
// sign-in page.
const titleSignIn = new RegExp(
  [
    `^(?:${signInWords})(?!${letterOrDigit})`,
    `^(?:${signInWordsWithoutSpaces})`,
    `(?<!${letterOrDigit})(?:${signInWords})[.!]*$`,
    `(?:${signInWordsWithoutSpaces})[.!]*$`
  ].join("|"),
  "u"
)

/** Whether a part of `title`, read as `statedTextOf` reads text, names signing in (`titleSignIn`). */
const namesSignIn = (title: string): boolean =>
  title.split(titleSeparatorOrColon).some((part) => titleSignIn.test(part.trim()))

// The elements a page marks as headings: HTML's, and any other whose `role`
// attribute holds the word "heading", in any case. That is wider than what
// assistive technology reads as a heading, which takes the first role it
// knows. Text under such an element states no status, so a wider match only
// keeps the sign from reading it.
const headingSelector = "h1, h2, h3, h4, h5, h6, [role~=heading i]"
// A text node that states a refusal's status and nothing else, in lower case with its white space collapsed.
const forbiddenStatusText = /^(?:(?:http|status|error)(?: code)?:? ?403|403 (?:forbidden|error))$/
// The numbers a status could be: runs of exactly three digits from 100 to 599.
const statusNumbers = /(?<!\d)[1-5]\d\d(?!\d)/g

/**
 * Whether `texts`, the text nodes a page shows outside elements with the
 * `hidden` attribute, its title's included, state that the page was refused
 * with 403 and name no other status, as `PageSignals.statesItIsForbidden`
 * says.
 */
const statesItIsForbiddenIn = (texts: ReadonlyArray<Text>): boolean => {
  const normalized = texts.map((node) => collapseWhiteSpace(node.data.normalize("NFKC").toLowerCase()))
  // A second statement names 403 a second time, which the count of numbers stops.
  return normalized.flatMap((data) => data.match(statusNumbers) ?? []).length === 1 &&
    texts.some((node, at) =>
      forbiddenStatusText.test(normalized[at] ?? "") && node.parentElement?.closest(headingSelector) == null
    )
}

// What a page says when it failed, in the words such pages use. Each names an
// error, and none a site or a vendor; a page that only could not load a part
// of itself, as a check's hidden fallback says, names none. English only, for
// now.
const errorPhraseList = ["something went wrong", "a client-side exception has occurred"]
const errorPhrases = new RegExp("\\b(?:" + errorPhraseList.join("|") + ")\\b")
// The last word of each phrase, which `namesAnError` looks for first.
const errorPhraseEnds = new RegExp(errorPhraseList.map((phrase) => phrase.slice(phrase.lastIndexOf(" ") + 1)).join("|"))

// A main content that shows fewer characters than this is a short notice. One
// that asks its visitor to click a button to continue shows a line or two, its
// button, and perhaps a countdown or the site's legal links beside them; a
// step of a checkout that asks the same also says what is being ordered, and
// runs past it.
const shortMainContent = 300

// Up to `characters` characters between a verb and what it asks for, within one sentence.
const withinASentence = (characters: number) => `[^.!?。！？]{0,${characters}}`
const sameSentence = withinASentence(80)
const englishVerb = "(?:click|tap|press)"
const germanVerb = "(?:klicken|tippen|drücken)"
const frenchVerb = "(?:cliquez|cliquer|appuyez|appuyer|touchez|toucher)"
const spanishOrPortugueseVerb = "(?:haga clic|haz clic|clique|pulse|presione|toque)"
const italianVerb = "(?:fai clic|fare clic|clicca)"
// A comma or none, with a space before it or not: `statedTextOf` joins text
// nodes with a space, so a phrase whose words end in markup before its
// comma, as "<strong>To continue</strong>, please click", reads "to
// continue , please click".
const comma = "(?: ?,)?"

// What a notice says when it asks its visitor to click, tap or press a button
// to continue, in the words such notices use, in lower case: in English, and
// common translations. A general list in several languages, which names no
// site. Each names the act of continuing, so that a page that asks for a
// click to another end, as "to download your invoice, click the button
// below", asks none; and a sentence that says it also asks for something else
// (`otherRequest`) asks for none of it.
const continuePhrases = new RegExp(
  [
    `${englishVerb}${wordEnd}${sameSentence}${wordStart}to (?:continue|proceed|go on)`,
    `to (?:continue|proceed)${comma} (?:please )?${englishVerb}`,
    "continue shopping",
    `${germanVerb}${wordEnd}${sameSentence}${wordStart}um fortzufahren`,
    `um fortzufahren${comma} ${germanVerb}`,
    `(?:klicken|tippen) sie (?:bitte )?auf ["„“]?weiter`,
    "weiter einkaufen",
    `${frenchVerb}${wordEnd}${sameSentence}${wordStart}pour continuer`,
    `pour continuer${comma} (?:veuillez )?${frenchVerb}`,
    `cliquez sur ["«“]? ?continuer`,
    "continuer (?:mes|vos) achats",
    `${spanishOrPortugueseVerb}${wordEnd}${sameSentence}${wordStart}para continuar`,
    `para continuar${comma} (?:por favor${comma} )?${spanishOrPortugueseVerb}`,
    "(?:seguir|continuar) comprando",
    `${italianVerb}${wordEnd}${sameSentence}${wordStart}per continuare`,
    "continua (?:lo )?shopping"
  ].map((phrase) => `${wordStart}(?:${phrase})${wordEnd}`).concat([
    // Chinese and Japanese, which set no space between words.
    `(?:点击|點擊|单击|單擊)${withinASentence(20)}(?:继续|繼續)`,
    "(?:继续|繼續)(?:购物|購物)",
    `続行するには${withinASentence(30)}(?:クリック|タップ|押)`,
    "(?:買い物|ショッピング)を続ける"
  ]).join("|"),
  "u"
)

// What a sentence asks for besides a button clicked to continue, in the
// languages above, which makes it ask for none: a button held down, which a
// check asks of its visitor to tell a person from a program, as "press and
// hold", "appuyez sur le bouton et maintenez-le" or "長押し"; reading,
// watching or listening on, which a link to the rest of an article asks, as
// "continue reading", "Weiter lesen" or "继续阅读"; and a link or an email, as
// a page that asks its visitor to confirm an address asks it to open.
const otherRequest = new RegExp(
  `${wordStart}(?:${
    [
      "hold",
      "holding",
      "maintenez(?:-le)?",
      "maintenir",
      "halten",
      "gedrückt",
      "mantenga",
      "mantén",
      "mantenha",
      "segure",
      "tieni premuto",
      "reading",
      "read on",
      "watching",
      "listening",
      "lecture",
      "lire",
      "lesen",
      "weiterlesen",
      "leyendo",
      "lendo",
      "leggere",
      "lettura",
      "links?",
      "liens?",
      "enlaces?",
      "e-?mails?",
      "courriel",
      "correo"
    ].join("|")
  })${wordEnd}|長押し|长按|長按|按住|阅读|閱讀|読む|链接|連結|リンク|邮件|郵件|メール`,
  "u"
)

// A word each of `continuePhrases` holds, for the act of continuing, which
// `signalsOf` looks for in a page's text before it reads the text again.
const continueWords = /continu|proceed|go on|weiter|fortzufahren|seguir|继续|繼續|続/u

// Where a sentence ends, in the languages above.
const sentenceEnds = /[.!?。！？]+/u

/**
 * Whether `text`, read as `statedTextOf` reads a page's, asks its reader to
 * click a button to continue in a sentence that asks for nothing else
 * (`continuePhrases`, `otherRequest`).
 */
const asksToContinueIn = (text: string): boolean =>
  text.split(sentenceEnds).some((sentence) => continuePhrases.test(sentence) && !otherRequest.test(sentence))

/**
 * A page's main content as Markdown and text find it (`MainContentSearch`):
 * the element they read, and the heading they put above it, which the
 * search took out of it for repeating the page's title.
 */
export interface FoundMainContent {
  readonly element: Element
  readonly heading: string | undefined
}

/**
 * How `signalsOf` finds a page's main content, for `asksToContinue`. `find`
 * searches for it as Markdown and text find it, which `signalsOf` asks only
 * of a page whose text asks to click a button to continue somewhere, since
 * the search reads the whole page again. `formatsParse` is the page as
 * Markdown and text parse it, when that is not the parse the signals read,
 * as in `http` Mode for a page with a `<noscript>`, which they show there:
 * its text, `<noscript>`'s included, is looked at too.
 */
export interface MainContentSearch {
  readonly formatsParse: Document | undefined
  readonly find: () => FoundMainContent | undefined
}

/**
 * The text of `document` that a browser running no scripts shows, its
 * `<noscript>` included, as `statedTextOf` reads a page's: what is outside
 * its scripts, styles and templates, and outside elements with the `hidden`
 * attribute, as a message a page keeps until it is needed.
 */
const textWithoutScriptsOf = (document: Document): string =>
  statedTextOf(
    descendantsOf(
      document.querySelector("body") ?? document.documentElement,
      (node) => isElement(node) && (notContentNames.has(node.localName) || node.hasAttribute("hidden"))
    ).filter(isText)
  )

// The controls a visitor presses: a `<button>`, an `<input>` that submits or is
// a button, and any element whose role is a button.
const controlSelector = "button, input[type=submit i], input[type=button i], input[type=image i], [role~=button i]"
// The fields a visitor types in, which make a form a search box or a sign-in
// rather than a notice's button: an `<input>` with no type, or one of text, a
// search, an address or a password, and a `<textarea>`.
const typingFieldSelector = "input:not([type]), input[type=text i], input[type=search i], input[type=email i], " +
  "input[type=password i], textarea"

/** Whether `element` is part of the page's frame or inside it (`isFrame`), as its menus, header and footer are. */
const inTheFrame = (element: Element): boolean => {
  for (let at: Element | null = element; at !== null; at = at.parentElement) {
    if (isFrame(at)) return true
  }
  return false
}

/**
 * Whether `page` offers a button to press, as a notice that asks its visitor
 * to click to continue does: a control (`controlSelector`) outside elements
 * with the `hidden` attribute, outside the page's frame (`inTheFrame`), where
 * a search box or a newsletter's sign-up sits on nearly every page, and
 * outside any form with a field to type in (`typingFieldSelector`), as a
 * search box or a sign-in form has. A link is no such control: a page that
 * asks its visitor to follow one, as to an order's history or an email's
 * confirmation, does not stop it before the page asked for.
 */
const offersAButton = (page: Document): boolean =>
  [...page.querySelectorAll(controlSelector)].some((control) =>
    control.closest("[hidden]") === null && !inTheFrame(control) &&
    control.closest("form")?.querySelector(typingFieldSelector) == null
  )

/**
 * Whether `main`, a page's main content as Markdown and text find it, is a
 * short notice that asks its visitor to click a button to continue, as
 * `PageSignals.asksToContinue` reads it: what a reader sees of it, with the
 * heading Markdown and text put above it.
 */
const isANoticeToContinue = (main: FoundMainContent | undefined): boolean => {
  if (main === undefined) return false
  const heading = collapseWhiteSpace(main.heading ?? "")
  return shownTextLengthOf(main.element) + heading.length < shortMainContent &&
    asksToContinueIn(statedOf(`${heading} ${statedTextOf(shownTextsUnder(main.element))}`))
}

/**
 * The text nodes under `root` that a page shows and does not hide with the
 * `hidden` attribute, in one walk as `shownUnder` makes, skipping a hidden
 * element with all under it.
 */
const unhiddenTextsUnder = (root: Node): Array<Text> =>
  descendantsOf(
    root,
    (node) => (isElement(node) && (unshown.has(node.localName) || node.hasAttribute("hidden"))) || inAFallback(node)
  ).filter(isText)

/**
 * The text nodes a page shows its reader, from a walk with `readsShown`
 * (`pageTextOf`): its title's, unless the title has the `hidden` attribute
 * or sits under an element that has it, as for the rest of its text; and the
 * body's.
 */
const shownTextsOf = ({ shown, title, titleHidden }: PageText): Array<Text> => [
  ...(title === undefined || titleHidden ? [] : childrenOf(title).filter(isText)),
  ...shown
]

/**
 * The text of `texts`, the text nodes a page shows, its title included, as
 * one line in lower case, with typographic apostrophes as the ASCII one the
 * phrases above are written with.
 */
const statedTextOf = (texts: ReadonlyArray<Text>): string => statedOf(texts.map((node) => node.data).join(" "))

/** `text` as `statedTextOf` reads a page's: in lower case, with typographic apostrophes as the ASCII one. */
const statedOf = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/[\u2018\u2019]/g, "'")
    .replaceAll(/\s+/g, " ")

const asciiWhiteSpace = new Set(["\t", "\n", "\f", "\r", " "])

/**
 * The delay of a refresh, read as the HTML standard reads the content of
 * `<meta http-equiv="refresh">` and the `Refresh` header: whole seconds, then
 * any digits and points, which are ignored, then the end, `;`, `,` or white
 * space before a URL. Anything else means there is no refresh: undefined.
 */
export const refreshDelayOf = (content: string): number | undefined => {
  let position = 0
  while (asciiWhiteSpace.has(content.charAt(position))) position += 1
  const digits = /^\d*/.exec(content.slice(position))?.[0] ?? ""
  position += digits.length
  if (digits === "" && content.charAt(position) !== ".") return undefined
  position += /^[\d.]*/.exec(content.slice(position))?.[0].length ?? 0
  const next = content.charAt(position)
  if (next !== "" && next !== ";" && next !== "," && !asciiWhiteSpace.has(next)) return undefined
  return digits === "" ? 0 : Number(digits)
}

const refreshAfterOf = (elements: ReadonlyArray<Element>): number | undefined => {
  const metas = elements.filter((element) =>
    element.localName === "meta" && element.hasAttribute("http-equiv") && element.hasAttribute("content")
  )
  for (const meta of metas) {
    if (meta.getAttribute("http-equiv")?.trim().toLowerCase() !== "refresh") continue
    const delay = refreshDelayOf(meta.getAttribute("content") ?? "")
    if (delay !== undefined) return delay
  }
  return undefined
}

/**
 * The signals of a parsed page, left as it is: what is inside its scripts,
 * styles, templates and `<noscript>` does not count, but for
 * `asksToContinue` in `http` Mode, which reads a `<noscript>` as Markdown
 * and text show it there (`MainContentSearch`); nor, for `characters`, what
 * else it leaves out, so that the same document can then be cleaned for
 * the Formats without being parsed again.
 * Its URLs are as the page wrote them, so the page's own address cannot name
 * a CAPTCHA. `mainContent` finds the page's main content for
 * `asksToContinue` (`MainContentSearch`).
 */
export const signalsOf = (document: Document, mainContent: MainContentSearch): PageSignals => {
  const shown = shownUnder(document)
  const elements = shown.filter(isElement)
  const text = statedTextOf(shown.filter(isText))
  // Read once for every phrase in other languages, each of which looks at it first to pass over a page with none.
  const inOtherLanguages = readInOtherLanguages(text)
  // The selector is compiled once, for the whole document: linkedom's
  // `matches` would compile it again for every element.
  const named = new Set(document.querySelectorAll(captchaSelector))
  // Not `document.body`: in linkedom it adds a `<body>` to a page of frames.
  const body = document.querySelector("body") ?? document.documentElement
  // The page's text holds every node's, joined with spaces, so a page whose
  // text holds no phrase has no node that does. So only a page whose text
  // holds it is walked for what the `hidden` attribute hides, in the one walk.
  const holdsBotPhrase = botSuspicionAnywhere.test(text)
  const pageText = pageTextOf(document, body, { readsShown: holdsBotPhrase })
  const title = pageText.title === undefined ? [] : childrenOf(pageText.title).filter(isText)
  // The blocks a reader sees, read only for a page whose text holds a phrase that is read in them, and once.
  let blocks: Array<string> | undefined
  const seenBlocks = (): Array<string> => (blocks ??= seenBlocksOf(body, title))
  return {
    words: wordsIn(pageText.counted),
    characters: charactersOf(pageText),
    captcha: elements.some((element) => named.has(element)),
    refreshAfter: refreshAfterOf(elements),
    // An input's type is matched in any case, but with nothing around it: a
    // browser makes `type=" password "` a text field.
    playsMedia: elements.some(playsMedia),
    passwordField: elements.some((element) =>
      element.localName === "input" && element.getAttribute("type")?.toLowerCase() === "password"
    ),
    form: elements.some((element) => element.localName === "form"),
    links:
      elements.filter((element) =>
        (element.localName === "a" || element.localName === "area") && element.hasAttribute("href")
      ).length,
    namesACheck: checkPhrases.test(text) ||
      (browserCheckPhrasesInOtherLanguages.test(inOtherLanguages) &&
        seenBlocks().some(holdsABrowserCheck)) ||
      namesACheckInOtherLanguages(inOtherLanguages, text, elements, title) ||
      (holdPhrase.test(text) && humanOrNoBot.test(text)),
    namesAProtection: protectionPhrase.test(text),
    suspectsABot: holdsBotPhrase && suspectsABotIn(shownTextsOf(pageText)),
    namesARefusal: refusalPhrases.test(text) ||
      (unusualTrafficAnywhere.test(inOtherLanguages) && seenBlocks().some(holdsAnUnusualTrafficNotice)),
    titleRefusesAccess: refusesAccess(statedTextOf(title)),
    titleNamesSignIn: namesSignIn(statedTextOf(title)),
    // The nodes are read only when the page's text holds 403, as every statement does.
    statesItIsForbidden: text.includes("403") && statesItIsForbiddenIn(unhiddenTextsUnder(document)),
    // Text nodes are read with a space between them, so a word in the
    // unhidden text is in one node, which the page's text also holds: a page
    // whose text has no word a phrase ends in names no error.
    namesAnError: errorPhraseEnds.test(text) && errorPhrases.test(statedTextOf(unhiddenTextsUnder(document))),
    onlyAFrame: drawsOnlyAFrame(body, pageText.drawn),
    // The main content is searched for only on a page whose text outside elements with the `hidden` attribute,
    // or the text its Formats read, asks so in some words, and that offers a button to press, in the parse Markdown
    // and text read, since the search reads the whole page again. The page's own text is read so only when it names
    // continuing somewhere, as every such request does, since that reads an attribute of every element.
    asksToContinue: ((continueWords.test(text) && continuePhrases.test(statedTextOf(unhiddenTextsUnder(document)))) ||
      (mainContent.formatsParse !== undefined &&
        continuePhrases.test(textWithoutScriptsOf(mainContent.formatsParse)))) &&
      offersAButton(mainContent.formatsParse ?? document) && isANoticeToContinue(mainContent.find()),
    headedAsACaptcha: headedAsACaptchaIn(statedTextOf(title), elements)
  }
}
