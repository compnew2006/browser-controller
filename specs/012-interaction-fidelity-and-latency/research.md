# Phase 0 — بحث وأدلة: أمانة الإيماءة وزمنها

**Feature**: `012-interaction-fidelity-and-latency` · **Date**: 2026-12-04

هذا الملف يجمع الأدلة التي بُنيت عليها المواصفة. كل مرجع سطر تحقّق منه فحص مباشر للكود في `HEAD` = `585a43c` (شجرة نظيفة) بتاريخ 2026-12-04، لا نقلًا عن التقرير.

## 1. مصدر القياس

التقرير `/Users/airm2/agent-browser-eval/REPORT.md` (19,839 بايت) يقارن `browser-controller` بـ `agent-browser` (vercel-labs) على `https://jqueryui.com`:

- المسح: 216 سجل صفحة / 136 صفحة متمايزة، 794 probe لكلتا الأداتين.
- agreement: 794 من 794 إلا 6 (أي 788 متطابقًا، رقم مشتق بالحساب لا منقول نصًا)؛ الفرق الوحيد 6 عناصر قائمة معطّلة.
- أخطاء حقيقية: صفر لكلتيهما. رفض صادق: 11 مقابل 17.
- السرعة: إيماءة وسيط 695.9ms مقابل 13.7ms؛ إجمالي 1163.8 ثانية مقابل 80.5 ثانية.
- السيناريوهات الدلالية: 18/19 مقابل 19/19؛ الفشل الوحيد `resizable`. **ملاحظة**: أرشيف `agent-browser` الحي لهذا البند فُقد (§2)، فادعاء `19/19` الحي لا يُتحقَّق منه من أرشيف.

**حدود القياس**: كل التوصيات مبنية على تحليل ثابت وقياس سلوكي. لم يُنفَّذ `npm test` ولا `lint` ولا `typecheck` ولا `build` على المستودع، ولم يُشغَّل `smoke:real-chrome`. الأرقام أهداف تُعاد قياستها، لا ضمانات.

## 2. المرآة المحلية كسطح قياس

بُنيت مرآة كاملة في `/Users/airm2/agent-browser-eval/local-mirror`: **233 ملفًا**، 3.0MB، تُخدم على `http://127.0.0.1:8766`.

- 136 صفحة عرض + 6 صفحات تصنيف (WordPress) + أصولها.
- jQuery 3.7.1 (للعروض) و4.1.0 (لهيكلة الموقع)، jQuery UI 1.14.2 مع ثيم base وأيقوناته.
- `wp-content/` و`wp-json/` لأصول صفحات التصنيف: base.css، main.js، خطوط، صور كتب، typesense minibar.
- بديلان محليان لـGoogle Maps: `vendor/google-maps-stub.js` (الواجهة ميتة بلا مفتاح) و`vendor/maps/staticmap.svg` (الـendpoint يُرجع `403`).
- 98 رابطًا خارجيًا باقٍ، كلها `<a href>` تنقّل — لا تحميل مورد من الشبكة.

**تحقق وظيفي**: `node verify-local.mjs` على 142 صفحة عبر CDP — أسماء حقول الملخّص الفعلية: `pages: 142, ok: 142, failed: 0, withExceptions: 0, withConsoleErrors: 0, withFailedLoads: 0, withBadStatus: 0, noJquery: 0, noUi: 0, zeroWidgets: 2`. صفحتان بلا ودجت مهيّأ (`effect/easing.html`، `position/cycler.html`) سليمتان لأنهما لا يُنشئان عناصر `ui-*` أصلًا.

**السيناريوهات على المرآة** (مقاسة 2026-12-04): `agent-browser` — `19/19` دلاليًا و`6/6` إطارات (`ab-canonical.json` و`ab-iframe.json`، وهما الآن نسختا المرآة). `browser-controller` — **18/19** دلاليًا (الفشل الوحيد `resizable`) و`6/6` إطارات (`local-bc-canonical.json` و`local-bc-iframe.json`).

**⚠️ فقدان أثر حي**: `ab-run.mjs` يكتب أسماء ثابتة، فتشغيل المرآة كتب فوق `ab-canonical.json` الحي، و`live-baseline/` لا يحوي نسخة منه — **نتيجة `agent-browser` الدلالية على الموقع الحي لم تعد قابلة للتحقق من الأرشيف**، ويبقى ادعاء `REPORT.md` بلا دليل أرشيفي. `ab-iframe.json` الحي محفوظ في `live-baseline/`. أُضيف `AB_OUT_PREFIX` إلى `ab-run.mjs` لمنع التكرار.

**404 مقصودة** تُطابق الأصل: `tabs/ajax/content4-error.html` (العرض يختبر معالج الخطأ)، و`autocomplete/search.json` و`search.php` و`*_32x32.png`.

## 3. مراجع الأسطر — تحقّق مباشر

كل مرجع فُحص في `HEAD` بتاريخ 2026-12-04:

| البند | المرجع | المحتوى الفعلي في الكود |
|---|---|---|
| T1 | `extension/handlers/interaction.js:23` | `const DRAG_STEPS = 10;` |
| T1 | `extension/handlers/interaction.js:212-227` | `mouseMoved` إلى `a` ثم `mousePressed` عند `a`، ثم حلقة `i = 1..10` تُوزّع الخطوات على `glideMs` |
| T2 | `extension/handlers/interaction.js:25` | `const SETTLE_MS = 300;` |
| T2 | `extension/handlers/interaction.js:85-95` | `settle()`: حلقة `sleep(25)` حتى `navigated` أو `fresh` أو `deadline` |
| T3 | `extension/lib/page-dom.js:1093` | `ms = Math.round(Math.min(650, 260 + dist * 0.4));` |
| T3 | `extension/lib/trusted-input.js:398-414` | `locatePointer`: `await sleep(loc.cursorMs)` ثم إعادة قياس بـ`cursor: { effect: 'track' }` |
| T4 | `extension/lib/page-dom.js:1012` | `const CURSOR_ID = '__bc-agent-cursor';` |
| T4 | `extension/lib/overlay.js:263` | `el.id = '__bc-lock-shield';` |
| T5 | `mcp-server/src/daemon.ts:103` | `const RATE_LIMIT_PER_MIN = envInt('BC_RATE_LIMIT_PER_MIN', 120, 0);` |
| T6 | `extension/lib/cdp-session.js:367-380` | مستمع `chrome.debugger.onEvent`: `Page.javascriptDialogOpening` (369)، `javascriptDialogClosed` (377)، `fileChooserOpened` (380) |
| T6 | `extension/lib/trusted-input.js:471-480` | `inputSession`: سباق `subscribeCdpEvents` مع `Page.javascriptDialogOpening` (477) يُسقط الإرسال الجاري ويضع `blocked` |
| T6 | `extension/lib/trusted-input.js:451` | `const open = getOpenDialog(tabId);` |
| T7 | `extension/handlers/interaction.js:101-113` | `inputResult(lines, settled, data, notes)`: `out = [...lines]` ثم `navigated:` ثم `dialog:` ثم `notes`، ثم `text: out.join('\n')` |
| T7 | `extension/handlers/interaction.js:318` | `inputResult([`clicked ${targetLabel(target)}${loc.onLabel ? ' via label' : ''}`, ...outsideLines(loc), ...downloaded], settled, {...})` |
| T7 | `mcp-server/src/tools/action-support.ts:326-332` | `actionHandler`: `const { expect, observe, rejectTarget, ...actionParams } = params;` |
| T8 | `extension/lib/drag-input.js:74-85` | `withFrames`: `Page.startScreencast` ثم `stopScreencast` في `finally` |
| T9 | `mcp-server/src/tools/batch.ts:285` | خطوة الدفعة `params: z.record(z.string(), z.unknown()).optional()` |

**ملاحظة على T6 — لا حماية طباعة في أي مكان**: `grep -rn "printRequested\|beforeprint\|execCommand" extension/ mcp-server/src/` يُرجع **صفر** نتائج. `browser_handle_dialog` يغطي `alert`/`confirm`/`prompt` فقط.

**ملاحظة على T6 — الآلية القائمة لا تكفي**: تعليق `inputSession` في `trusted-input.js:455-470` يشرح أن نافذة JS تفتحها نقرة تحجب الصفحة، فلا يُقرّ الـrenderer بالإرسال الذي فتحها، فيُسقط الإرسال الجاري. الطباعة الأصلية من **نفس الصنف** (نافذة أصلية تحجب الصفحة)، لكن السباق القائم مبني على حدث CDP (`Page.javascriptDialogOpening`) **وليس للطباعة حدث يُربط عليه** — `Page.printRequested` غير موجود أصلًا. فالإصلاح الصحيح هو **الحارس المحقون** في §3.3، لا تمديد السباق القائم. هذه الملاحظة في صياغتها الأولى كانت توصي بتمديد السباق، وقد صُحّحت.

**ملاحظة على T7 — لماذا الوسيط 28 حرفًا**: النتيجة مصفوفة أسطر لا سطر واحد. السطر الأول `clicked <label>`، ثم `via label` اختياريًا، ثم `outsideLines(loc)`، ثم `downloaded`، ثم ما أضافته التهدئة (`navigated:` أو `dialog:`)، ثم `notes`. فـ`brief` يعني `out[0]` — سطر الإيماءة وحده.

## 3.1 قيد حاسم على T4 — `isExtensionNode` يعتمد على المعرّف

`extension/lib/page-dom.js:51-64`:

```js
/**
 * Elements the extension injects into pages (lib/overlay.js, the agent cursor
 * below). They are never page content: find, snapshot and text skip them.
 */
const EXTENSION_IDS = new Set(['__bc-lock-shield', '__bc-agent-cursor']);
function isExtensionNode(el) {
  for (let cur = el, guard = 0; cur && cur.nodeType === 1 && guard < 512; guard++) {
    if (EXTENSION_IDS.has(cur.id)) return true;
    cur = cur.parentElement || (cur.parentNode && cur.parentNode.host) || null;
  }
  return false;
}
```

يُستخدم في موضعين: `page-dom.js:59` (داخل `isExtensionNode`) و`page-dom.js:970` (`if (EXTENSION_IDS.has(n.id)) return; // the lock shield's label is not page text`).

**ثلاث نتائج تغيّر تصميم T4:**

1. **`browser-controller` نفسه لا يتلوّث.** `find` و`snapshot` و`text` تستبعد المؤشر والدرع أصلًا بالمعرّف. التلوّث الذي قاسه التقرير يقع في **تحقّق خارجي**: وكيل يقرأ `document.querySelectorAll('[id]')` عبر `browser_evaluate` ويقارن المستطيلات. المؤشر لا يغيّر المعرّف، بل يغيّر **مستطيل** العنصر الحامل له.
2. **إسقاط `id` المؤشر يكسر الاستبعاد.** `isExtensionNode` يطابق `cur.id`. بلا معرّف، يدخل المؤشر في `find` و`snapshot` و`text` — وهو انحدار أسوأ من المشكلة نفسها. فأي تغيير على المعرّف **يجب أن يحدّث `isExtensionNode` والفلتر في `:970` في التعديل نفسه**.
3. **Shadow DOM يكسر الاستبعاد أيضًا.** الحلقة تصعد عبر `cur.parentElement || (cur.parentNode && cur.parentNode.host)`. عنصر داخل shadow root يصل إلى الـhost، لكن إن لم يحمل الـhost أحد `EXTENSION_IDS` يُرجع `false`، فيتسرّب المؤشر.

**استخدامات المعرّفين (كلها داخلية، وكلها تتأثر):**

| المعرّف | مواضع الاستخدام |
|---|---|
| `__bc-lock-shield` | `overlay.js` 122، 176، 179، 246، 483، 512 (ستة `getElementById`) · `overlay.js:263` (`el.id =`) · `page-dom.js:1107` · `EXTENSION_IDS` · 6 ملفات اختبار |
| `__bc-agent-cursor` | `page-dom.js:1018` (`el.id = CURSOR_ID`) · `page-dom.js:1071` (`getElementById`) · **`overlay.js` 255، 329، 492، 526، 549 (خمسة `getElementById`)** · `EXTENSION_IDS` · `tests/agent-cursor.test.ts:32` (يطابق `el.id`) · `tests/extension-session-roster.test.ts:124` (يطابق النص المحقون) · `docs/audit/inventory-extension.md:558` |

ملفات الاختبار التي تذكر `__bc-lock-shield` بالاسم: `tests/extension-shield.test.ts`، `tests/wp2b-overlay.test.ts`، `tests/wp2a-click-actionability.test.ts`، `tests/v3-shot.test.ts`، `tests/wpf1-controls.test.ts`، `tests/wp1-find-snapshot.test.ts`.

**التصحيح**: صياغة الخطة الأولى «الدرع يحتاج `id` داخليًا؛ المؤشر لا يحتاج» **خاطئة في شقّيها**. كلاهما يحتاج معرّفه داخليًا، وكلاهما يقع في فضاء معرّفات الصفحة. لكن التجربة في §3.4 تُظهر أن **الدرع لا يلوّث البصمة** (موجود قبل أول بصمة ومستطيله ثابت) بينما **المؤشر يلوّثها**. فالتصميم الصحيح: **إخراج معرّف المؤشر وحده من فضاء الصفحة** (مثل `data-bc-cursor`) مع تحديث `isExtensionNode` والفلتر في `:970` في التعديل نفسه، **وإبقاء معرّف الدرع كما هو**. خيار «إبقاء المعرّفين وتوسيع `isExtensionNode`» **لا يحقّق SC-004** — انظر §3.4. واختبارات الدرع الستة لا تتأثر ما دام معرّفه ثابتًا؛ ما يتأثر هو اختبارا المؤشر.

**ملاحظة على T9**: `grep -n "settle" mcp-server/src/tools/batch.ts` لا يُرجع شيئًا. `batch.ts` لا يعرف `settle` أصلًا، فالتوصية تتطلب معاملًا جديدًا لا تعديل معامل قائم.

## 3.2 تصحيح: عيّنة `target_resolution_ms` في التقرير ملوّثة بالإخفاقات السريعة

**الأرشيف الصحيح**: أرقام `REPORT.md` §2.4 مشتقة من **`bc-sweep-raw-all.json`** (793 probe، 579 نقرة، 398 ناجحة) لا من `bc-sweep-all.json` (794 probe، 580 نقرة، 414 ناجحة). أُعيد الحساب من الاثنين:

| الأرشيف | المرشّح | n | وسيط `target_resolution_ms` | p90 | نسبة > 100ms |
|---|---|---|---|---|---|
| raw | كل النقرات | 562 | **2.9ms** | **361.6ms** | 37.2% |
| raw | النقرات الناجحة | 398 | **285.1ms** | 375.2ms | — |
| processed | كل النقرات | 580 | 3.6ms | 361ms | 38.1% |
| processed | النقرات الناجحة | 414 | **286.5ms** | 370.8ms | **53.4%** |
| processed | النقرات الفاشلة | 166 | 1.6ms | 2.9ms | 0% |

صفّ «raw / كل النقرات» يطابق أرقام التقرير **حرفيًا** (2.9ms، 361.6ms، 37.2%). فالتقرير محسوب على كل النقرات بما فيها الإخفاقات السريعة، التي تُحلّ في ~1.6ms (تفشل قبل اكتمال تحليل الهدف) فتسحب الوسيط من ~285ms إلى 2.9ms.

**الأثر على التوصية T3:** التقرير يعرضها كمسألة ذيل («الوسيط سليم والـp90 سيئ»). الواقع أن **وسيط النقرة الناجحة 285–286ms**، و53.4% منها تتجاوز 100ms — مشكلة عريضة لا ذيل. المكسب المتوقع من T3 أكبر مما يقوله التقرير. الأرشيفان متفقان على هذا الاستنتاج.

**الأثر على `إجمالي النقرة 351.9ms`:** = 0.1 + 2.9 + 22.0 + 319.9، أي **مجموع أربعة أوساط** لا وسيط مجموع، ومبني فوق ذلك على الوسيط الملوّث. وسيط مجموع المكونات (`tab_lookup + target_resolution + input_dispatch + settle`) للنقرة الناجحة: **614.4ms** في الأرشيف الخام (n=398)، و**627.0ms** في المعالَج (n=414)، و**614.4ms** على المرآة (n=413). الرقم `629.75` الذي ورد في مراجعة مستقلة **لم يتكرّر** تحت أي تعريف جرّبته (أربعة مكونات، خمسة مع `connection_ms`، كل النقرات، أو دمج القطع الثلاث) — `jq-verify-claims.py` يُعيد إنتاج الأرقام أعلاه.

**الأثر على «59.4%»:** هذا الرقم **نسبة مجمّعة** `sum(settle)/sum(ms)` على **الأرشيف الخام**، وهو **غير قابل للنقل** بين الأرشيفات: على المعالَج 37.2% وعلى المرآة 37.1%. النسبة إلى مجموع المكونات مجمّعةً: 60.2% خام · 59.9% معالَج · 61.0% محلي. أما **وسيط النسبة لكل نقرة** — وهو ما يصف نقرة نموذجية — فهو **50.9%** خام · **50.5%** معالَج · **51.5%** محلي (و49.4% من زمن الاستدعاء الكامل محليًا). ونسبة `319.9/351.9 = 90.9%` تقسم وسيطًا على مجموع أوساط، فهي ليست نسبة من زمن نقرة أصلًا. **الخلاصة: التهدئة نحو نصف زمن النقرة النموذجية، لا 59.4% ولا 90.9%.**

**الأثر على «99.2%»:** يتكرّر تمامًا على الأرشيف الخام كـ«تهدئة > 100ms»: 395/398 = 99.2%. على المعالَج 411/414 = 99.3% وعلى المرآة 410/413 = 99.3%. أما «تُدفع كاملة» (≥ 300ms) فهي 97.5% خام و97.8% معالَج ومحلي. الرقم صحيح لكنه يحتاج تعريفه.

**ما يبقى صحيحًا في التقرير:** `settle_ms` 319.9ms (raw) · `interaction_ms` 962.5ms (raw) · حجم نتيجة الإيماءة 28/24/52 بايت · بصمات 609/457 و152 زائفًا — كلها مطابقة تمامًا.

**منهجية خط الأساس المحلي**: كل مقياس زمني في `jq-local-baseline.py` يُحسب على **الإيماءات الناجحة فقط**، مع إبلاغ نسبة الإخفاق منفصلة. التشغيل المحلي أعطى 793 probe — مطابق لعدد الـraw. **تنبيه على التسميات**: صفّ `drag ms` في `jq-local-baseline.py` هو **زمن الاستدعاء الكامل** (وسيط 971.1ms، p90 1248.5ms) لا `interaction_ms` (وسيط **961.4ms**، p90 **1039.8ms**، n=174). و`settle share of call` نسبة إلى زمن الاستدعاء الكامل (49.4% وسيطًا محليًا).

## 3.3 تصحيح حرج: `Page.printRequested` غير موجود في بروتوكول CDP

الخطة الأولى بنت T6 على «تمديد السباق القائم بـ`Page.printRequested`». **هذا الحدث غير موجود.**

فحص بروتوكول CDP v1.3 الكامل (1,428,441 بايت، 53 نطاقًا، 210 حدثًا، 598 أمرًا): **صفر** حدث يحمل «print» في اسمه. نطاق `Page` فيه 28 حدثًا، none منها للطباعة. السلسلة `printRequested` لا تظهر في أي موضع. الأمر الوحيد المتعلق هو `Page.printToPDF` — وهو **أمر** لا حدث، ولا يُطلَق عند طلب المستخدم طباعة.

الآلية القائمة في `trusted-input.js:471-480` مبنية على أحداث CDP (`Page.javascriptDialogOpening` → `blocked` + `wake()`)، فلن يوجد حدث للطباعة يُربط عليه. و`beforeprint` حدث DOM لا حدث CDP، ويُطلَق **بعد** بدء طلب الطباعة، فلا يُلغي `Input.dispatchMouseEvent` المعلّق.

**التصميم الصحيح — حارس محقون**: مكتبة القياس في `/Users/airm2/agent-browser-eval/jq-lib.js:10-29` عالجت المشكلة نفسها بطريقة مثبتة: تعترض `window.print` و`document.execCommand('print'|'printpreview'|'saveas')`، تُسجّل الطلب، وتُرجع دون فتح النافذة الأصلية — مع تمرير كل أوامر `execCommand` الأخرى إلى التنفيذ الأصلي. هذا ما أبقى المسح دون تعليق.

**المقايضة الصريحة**: الحارس يغيّر سلوك الصفحة — الطباعة تصبح طلبًا مُسجَّلًا لا نافذة أصلية. وهي المقايضة نفسها التي يقبلها `browser_handle_dialog` للنوافذ. البديل (فحص `onclick` قبل النقر) هشّ ولا يغطي المستدعين غير المباشرين.

**ما يحتاج قرارًا**: هل يُبلَّغ عن طلب الطباعة في نتيجة الإيماءة (مثل `dialog:` اليوم) أم يُرفض الإيماءة بخطأ؟ الإبلاغ أنفع للوكيل وأقل كسرًا.

## 3.4 تجربة: من يلوّث البصمة الخام فعلًا؟ (2026-12-04)

`probe-shield-cursor.mjs` على المرآة (`button/default.html`) يسجّل عناصر `__bc` ومستطيلاتها بعد كل خطوة:

| الخطوة | عناصر `__bc` | المستطيلات |
|---|---|---|
| بعد `browser_navigate` | `__bc-lock-shield` | 0,0,1280,900 |
| بعد `browser_snapshot` | `__bc-lock-shield` | ثابت |
| بعد أول نقرة | الدرع + `__bc-agent-cursor` | المؤشر 85,97 بحجم 0×0 |
| بعد نقرة ثانية على الهدف نفسه | كما هما | المؤشر 85,97 — لم يتحرك |

**النتيجة**: البصمة الخام تغيّرت بعد النقرة الأولى (`true`) والمحايدة لم تتغيّر (`false`) — بصمة زائفة واحدة مصدرها المؤشر. بعد النقرة الثانية على الهدف نفسه لم تتغيّر أي بصمة، لأن المؤشر لم يتحرك.

**ثلاث نتائج تغيّر تصميم T4:**

1. **الدرع ليس مصدر التلوّث.** هو موجود قبل أول بصمة — `canDrawShield` في `dispatch/router.js:238` لا يشترط أداة كتابة، فأي استدعاء يرسمه — ومستطيله `position:fixed; inset:0` ثابت. فلا يُنتج فرقًا بين البصمتين، ويبقى معرّفه كما هو، واختباراته الستة خضراء.
2. **المؤشر وحده يلوّث.** يظهر مع أول إيماءة ويتحرك مع كل هدف جديد. في المسح المحلي 153 بصمة زائفة من 608، منها **84 على أول إيماءة ناجحة في الصفحة** (ظهور المؤشر) و69 على إيماءة لاحقة (حركته).
3. **«إبقاء المعرّفين» لا يحقّق SC-004.** ما دام المؤشر يحمل `id` في فضاء الصفحة، فمستطيله يدخل مسح `[id]` ويتغيّر مع حركته. الطريق الوحيد إلى SC-004 هو **إخراج معرّف المؤشر من فضاء الصفحة** مع تحديث الاستبعاد في التعديل نفسه.

**أثر على حجم التعديل**: معرّف المؤشر مستخدم في **سبعة مواضع** خارج `EXTENSION_IDS` — `page-dom.js:1018`، `page-dom.js:1071`، و`overlay.js` 255، 329، 492، 526، 549 — وفي اختبارين (`tests/agent-cursor.test.ts:32` يطابق `el.id`، `tests/extension-session-roster.test.ts:124` يطابق النص المحقون) وفي `docs/audit/inventory-extension.md:558`. جدول §3.1 الأول أغفل المواضع الخمسة في `overlay.js` ونسب `page-dom.js:1107` إلى المؤشر وهو للدرع.

## 3.5 تصحيح حرج: «الانتظار الإجباري» لحدّ المعدل لم يُقَس

`SC-005` و`T5` مبنيان على «مسح 216 صفحة = 2236 استدعاء = 18.6 دقيقة انتظار إجباري». **هذا الرقم ليس أثر حدّ المعدل.**

- عدد الاستدعاءات في المسح المحلي **2234**، مُعاد بناؤه: 216 صفحة × 3 (`browser_navigate` + `browser_snapshot` + `browser_evaluate` للاكتشاف) + 793 probe × 2 (الإيماءة + `browser_evaluate` للبصمة) = 648 + 1586.
- `bc-driver.mjs:16-31`: الـRig **يتهدّى بنفسه** بميزانية `BC_BUDGET` (افتراضي **110** استدعاء/دقيقة) قبل كل استدعاء، فلا يبلغ حدّ الـdaemon (120) أصلًا.
- **صفر رفض `RATE_LIMITED`** في المسح الحي (794 probe) وفي المحلي (793 probe)؛ ولا أي `RATE` في `errText`.
- 2234 ÷ 110 = **20.3 دقيقة**، وهو ما يطابق زمن المسح المرصود ضمن Phase 0 (إجمالًا 21m35s: `phase0-baseline.log` من `15:55:38Z` إلى `16:17:13Z`).

**الأثر**: رفع `RATE_LIMIT_PER_MIN` من 120 إلى 600 **لا يغيّر شيئًا لهذا الـRig** — هو محدَّد بـ110/دقيقة من تلقاء نفسه. الأثر الحقيقي لحدّ المعدل لم يُقَس في هذا المشروع. لقياس T5 يجب رفع `BC_BUDGET` (مثلًا 600) وإعادة التشغيل على 120 ثم 600، وقيس عدد الرفض وزمن الجدار.

**ما يبقى صحيحًا**: حدّ 120/دقيقة يفرض **أرضية نظرية** 2234 ÷ 120 = 18.6 دقيقة على أي عميل لا يتهدّى، وعند 600 تصبح 3.7 دقيقة. المستفيد الحقيقي هو حلقة وكيل سريعة (`browser_evaluate` متتابع)، لا هذا المسح.

## 4. السبب الجذري لعيب السحب — مُثبَت بالتجهيز العكسي


1. jQuery UI لا يبدأ التحجيم عند الضغط، بل عند أول `mousemove` بعده: `$.ui.mouse._mouseMove` → `_mouseDistanceMet` → `this._mouseStart(this._mouseDownEvent, event)`.
2. محور التحجيم يُقرأ لحظة البدء من آخر `mouseover` على مقبض (`resizable._renderAxis`).
3. `DRAG_STEPS = 10` يجعل أول خطوة في سحب 90×50 هي (+9,+5)، فتُخرج المؤشر من مقبض `se` إلى مقبض `e` المتراكب، فيقع `mouseover` على `e` قبل أن يبدأ التحجيم. **ملاحظة**: هذا السحب 90×50 هو سحب التجهيز العكسي على `agent-browser`؛ أما السيناريو القانوني في الـRig فيستخدم `dx: 90, dy: 70` (`jq-scenarios.mjs:35`) — والعيب نفسه يتكرر فيه (محليًا `ok: false`).

**التجهيز العكسي على `agent-browser`** (نفس الأداة، نفس الصفحة):

| الخطوة الأولى | النتيجة |
|---|---|
| خشنة (+9,+5) | 258×168 · `axis=e` · `width:240px` فقط |
| ناعمة (+3,+2) | 258×218 · `axis=se` · `width:240px; height:200px` |

**التتبع داخل الودجت**: `_mouseCapture` و`_mouseDown` عند `axis=se`، ثم `_mouseStart` دخل بـ`axis=e`.

## 5. ما يفعله الإصلاح المقترح بالضبط

اليوم (`interaction.js:212-215`):

```js
await input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
pressed = await input.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', clickCount: 1 });
```

المطلوب: بعد `mousePressed` وقبل حلقة الخطوات، `mouseMoved` إلى نقطة **داخل مستطيل العنصر المضغوط** (1–2 بكسل عن نقطة الضغط، أو مركز المستطيل المضغوط إن كان أصغر). هكذا يقرأ الودجت محوره من المقبض المضغوط.

**خطر معروف**: إن كان المقبض المضغوط أصغر من بكسلين، أو إن كان العنصر المضغوط يغطي نقطة الهدف، يجب ألا تُرسل الحركة إلى عنصر آخر. يُسجَّل ذلك في الاختبار.

## 6. الأدوات والوكلاء

`obra/superpowers` منهجية: brainstorming → using-git-worktrees → writing-plans → subagent-driven-development → executing-plans → test-driven-development → requesting-code-review → finishing-a-development-branch. الفلسفة: TDD، نظامية على عشوائية، تقليل التعقيد، أدلة قبل ادعاءات.

`wshobson/agents` كتالوج: 93 إضافة، 199 وكيل، 185 مهارة، 103 أمر. السوق المسجَّل `claude-code-workflows`.

**قيد موثّق**: `wshobson/agents` يوثّق مسارات تثبيت لـClaude Code وCodex CLI وCursor وOpenCode وAntigravity CLI وCopilot وPi. MiniMax Code ليس من بينها، فمسار التثبيت لهذا الـharness غير موثّق من ذلك المستودع. الخطة تعامل التثبيت كخطوة اختيارية، وتذكر المسار المرجعي لـClaude Code دون ادعاء أنه يعمل هنا.

## 7. قوانين المستودع ذات الصلة

من `docs/lessons.md` — أربعة قوانين مفروضة بآلية:

1. إذا تكرّر المعرّف في N مواضع، يجب اختبار يثبت اتفاقها. الأسماء المستعارة تُخفي الانجراف.
2. «إفشال الاستدعاء» يعني إلغاء العمل، لا نسيان الطلب.
3. التعليق وعد للقارئ التالي؛ إن لم يفعل الكود ما يقوله، يُصلح أحدهما.
4. ضع السياسة بجوار ما تصفه؛ الجدول الموازي رخصة للنسيان.

**تطبيق على هذه الميزة**: إضافة معامل `settle` إلى الإيماءة وإلى خطوة الدفعة معًا تخلق معرّفًا في موضعين — القانون 1 يقتضي اختبارًا يثبت اتفاقهما. وهذا سبب إضافي لوضع `settle` في عقد واحد مشتق، لا في جدولين.

## 8. ما لم يُقَس ولا يُدَّعى

- لم يُقَس أثر أي تعديل؛ كل الأرقام في `Success Criteria` أهداف.
- لم يُختبر الحارس المحقون على إصدارات Chrome الأخرى؛ التصميم لا يعتمد على حدث CDP أصلًا، فالمخاطرة محصورة في توافق `window.print` و`document.execCommand`.
- لم يُقَس أثر حدّ المعدل على الإطلاق (§3.5): الـRig يتهدّى بنفسه، فلا يبلغ الحدّ.
- لم يُقَس أثر رفع حدّ المعدل على حماية الحلقة اللانهائية.
- لم يُختبر أي تعديل على Shadow DOM للمؤشر؛ قد يكسر منطق الدرع في `overlay.js`.
- المرآة تُطابق الأصل في المسارات، لكن `tabs/ajax/content3-slow.html` يُخدم فورًا محليًا، فعرض «التحميل البطيء» لا يُختبر زمنيًا.
