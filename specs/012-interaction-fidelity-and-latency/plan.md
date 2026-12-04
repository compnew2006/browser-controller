# خطة التنفيذ: أمانة الإيماءة وزمنها

**Branch**: `main` فعليًا؛ `012-interaction-fidelity-and-latency` معرّف ميزة Spec Kit وليس branch موجودة.
**Date**: 2026-12-04 · **Spec**: [spec.md](spec.md) · **Research**: [research.md](research.md)
**Status**: مقترحة لمراجعة المالك؛ لا ترخّص التنفيذ.

## Summary

تنفيذ التوصيات التسع T1–T9 من القياس الأساسي بين `browser-controller` و `agent-browser`، على أربع مراحل مستقلة الدمج. المرحلة A تعالج عيبين في الصحّة (محور السحب القطري، وتعليق الجلسة بالطباعة). المرحلة B تعالج أكبر عيوب السرعة (التهدئة الثابتة، انزلاق المؤشر، screencast، وتهدئة الدفعة). المرحلة C تنظّف DOM من المؤشر المحقون. المرحلة D تضبط سطح الاستدعاء (حدّ المعدل، واختصار النتيجة).

كل بند تعديل على كود المشروع المملوك (`EVOLVE`)، لا يمسّ كود طرف ثالث، ولا يضيف اعتمادًا. القياس كله على المرآة المحلية `http://127.0.0.1:8766`، التي تُزيل الشبكة كمتغير وتُعيد إنتاج سلوك الأصل. كل مرحلة تُشحن وحدها بعد مراجعة مستقلة.

## Technical Context

**Language/Version**: TypeScript وES modules على Node `^22.18.0 || ^24.11.0 || >=26.0.0`؛ JavaScript في Chrome MV3 للامتداد. البيئة التي قُرئت: Node `v26.7.0`، `HEAD` = `585a43c`، شجرة نظيفة.

**Primary Dependencies**: القائمة فقط — `@modelcontextprotocol/sdk`، `zod`، `ws`، و`node:crypto` / `node:fs`. لا تضيف الخطة حزمة ولا ترقية.

**Storage**: لا تغيير. لا كيانات بيانات جديدة ولا هجرات. السطح الجديد معاملات خيارات ومتغير بيئة واحد.

**Testing**: Vitest. كل بند يحمل اختبار انحدار يفشل قبل التعديل وينجح بعده (دورة red-green). اختبارات العقود المتأثرة إلزامية. القياس السلوكي على المرآة عبر Rig خارج المستودع.

**Target Platform**: daemon محلي أحادي المالك على أنظمة Node المدعومة، وChrome extension MV3. اختبارات CI المعلنة في `AGENTS.md`.

**Project Type**: MCP server + daemon محلي + Chrome extension؛ لا خدمة خارجية ولا قاعدة بيانات جديدة.

**Performance Goals**: أهداف تُقاس ويُبلَّغ عنها كما هي، لا SLO ولا ضمانات. وسيط `settle_ms` ≤ 60ms (اليوم على المرآة **319.1ms**)؛ وسيط `interaction_ms` ≤ 450ms (اليوم **961.4ms**)؛ وسيط `target_resolution_ms` للنقرات الناجحة ≤ 60ms (اليوم **279.8ms**) وp90 ≤ 120ms (اليوم **368ms**)؛ `startScreencast` صفر في تبويب مرئي؛ نتيجة مختصرة ≤ 10 بايت (اليوم 28). **كل أرقام «اليوم» هنا من خط الأساس المحلي (Phase 0) لا من `REPORT.md`.**

**ملاحظة منهجية**: أرقام `REPORT.md` لـ`target_resolution_ms` (وسيط 2.9ms، 37.2% > 100ms) محسوبة على كل النقرات بما فيها 166 إخفاقًا سريعًا تُحلّ في ~1.6ms. الوسيط الصحيح للنقرات الناجحة 285.1ms (خام) و286.5ms (معالَج) و**279.8ms على المرآة**، و53.3% منها تتجاوز 100ms محليًا. كل أرقام خط الأساس في هذه الخطة محسوبة على **الإيماءات الناجحة فقط** ومن **المرآة المحلية** (`jq-local-baseline.py` و`jq-verify-claims.py`). انظر [research.md](research.md) §3.2.

**Constraints**: لا انحدار في المجموعة الكاملة لاختبارات المشروع. لا انحدار في زمن السحب في التبويب الخلفي. `BC_RATE_LIMIT_PER_MIN=0` يبقى تعطيلًا صريحًا. الشكل المطوّل لنتيجة الإيماءة يبقى افتراضيًا. مسار `alert`/`confirm`/`prompt` لا يتغيّر. لا تعطيل ولا حذف ولا إضعاف اختبار لتمرير التنفيذ.

**Scale/Scope**: ثلاثة بنود صحّة وسلامة (T1، T4، T6)، أربعة بنود زمن (T2، T3، T8، T9)، بند سياسات (T5)، بند توكنز (T7). تسعة بنود، أربع مراحل، ملف مصدر رئيسي واحد لكل بند تقريبًا.

## Constitution Check

`constitution.md` في الجذر **مقترح pending gates A–D and token tests**، و`.specify/memory/constitution.md` مرآة له وليست سياسة معتمدة. لم يُفحص تطابق بصمة المصدر بين الجذر والمرآة، فلا يُعتمد على المرآة. ما يلي مفصول بين ما هو ملزم فعلًا وما هو مقترح.

**ملزم فعلًا (من `AGENTS.md` وتعليمات المالك):**

- البوابة الكاملة قبل إعلان الإنجاز: `npm run lint`، `npm run typecheck`، `npm run build`، `npm run test:coverage`، `npm run security:audit`، `npm run context:lint`، `npm run context:measure`، `npm run arch:check`.
- رسائل Commit بصيغة Conventional Commits محدّدة النطاق، مثل `fix(interaction): ...` أو `perf(overlay): ...`.
- فتح issue قبل التغييرات الكبيرة، كما يطلب `README.md`.
- المتطلبات تحدد السلوك المقصود؛ المصدر يُظهر التنفيذ الحالي؛ الاختبارات تغطي المسارات المُمارسة. Graphify وcodebase-memory خرائط لا أدلة.
- مراجعة مستقلة لتغييرات السلوك والأمن؛ النتائج أدلة لا موافقة.

**مقترح من الدستور (يُطبَّق كإجراء احترازي، لا كسياسة معتمدة):**

- المادة 2: المستوى المقترح `CONTROLLED` للبنود كلها (تغيير سلوك وعقد). يُرفع إلى `CRITICAL` لبند T5 إن قرر المالك أن حدّ المعدل حماية أمنية لا مجرد حماية موارد؛ عند الشك يُختار الأعلى.
- المادة 4: الوضع `EVOLVE` — مشروع قائم بخط أساس مثبت، مع إدارة التوافق والتغييرات الكاسرة. لا يوجد `REIMPLEMENT`.
- المادة 6: عقد مقروء آليًا مرتبط باختبارات سلوكية. صيغة العقد هنا: JSON Schema لمعاملات الأدوات، في `contracts/tool-schema-deltas.md`.
- المادة 8: صفر تعديل على الطرف الثالث — لا ينطبق، فكل التعديلات على كود المشروع المملوك.
- المادة 12: كل ادعاء مؤثر يحمل `claim_id` و`source_revision` و`evidence_ids` و`tool_version`. أرقام القياس في هذه الخطة `OBSERVED` من `REPORT.md`، وتصبح `VERIFIED` فقط بعد إعادة القياس على المرآة.
- المادة 16: `EVOLVE` يقتضي الانحدار الكامل + اختبارات العقود المتأثرة.
- المادة 19: مراجعة مستقلة عن المنفذ، وأدلة CI على الـSHA النهائي.
- المادة 24: ميزانية توكنز وسجل استهلاك. لا يُدَّعى توفير دون مقارنة قابلة للتكرار.

**انحراف عن هيكل المادة 6**: المادة تقترح `specs/features/<feature>.md` و`specs/contracts/<feature>.<ext>` و`specs/evidence/<feature>/manifest.json`. المستودع يستخدم فعليًا `specs/NNN-slug/`، وهو ما اختاره المالك. الخطة تتبع التخطيط الفعلي وتذكر الانحراف هنا بدل ادعاء المطابقة.

**لا مخالفات تتطلب `Complexity Tracking`.**

## Project Structure

### Documentation (this feature)

```text
specs/012-interaction-fidelity-and-latency/
├── spec.md                        # المواصفة (Phase 0 input)
├── plan.md                        # هذا الملف
├── research.md                    # أدلة Phase 0 ومراجع الأسطر المتحقّق منها
├── contracts/
│   └── tool-schema-deltas.md      # معاملات الأدوات الجديدة (Phase 1)
├── quickstart.md                  # إعادة القياس على المرآة (Phase 1)
└── tasks.md                       # المهام T001–T110 (Phase 2) — انحراف مقصود: تجميع حسب المرحلة
```

`data-model.md` لا يُنشأ: لا كيانات بيانات ثابتة ولا هجرات. السطح الجديد موثّق في `contracts/`.

### Source Code (repository root)

```text
extension/
├── handlers/interaction.js        # T1 (DRAG_STEPS، حلقة السحب) · T2 (SETTLE_MS، settle) · T9 (settle في الدفعة)
├── lib/page-dom.js                # T3 (مدة الانزلاق) · T4 (CURSOR_ID)
├── lib/trusted-input.js           # T3 (locatePointer وإعادة القياس)
├── lib/overlay.js                 # T4 (درع الحجب)
├── lib/drag-input.js              # T8 (withFrames، screencast)
└── handlers/…                     # T6 (حماية الطباعة) · T7 (نتيجة مختصرة)

mcp-server/
└── src/daemon.ts                  # T5 (RATE_LIMIT_PER_MIN)
└── src/tools/batch.ts             # T9 (معامل settle للخطوة)

tests/                             # اختبار انحدار لكل بند
```

**Structure Decision**: لا هيكل جديد. كل بند يعدّل ملفًا قائمًا، فالمخاطرة في التداخل لا في البناء. `settle` يُعرَّف مرة واحدة ويُشتق منه موضعان (الإيماءة، خطوة الدفعة) — تطبيقًا للقانون 1 في `docs/lessons.md`.

## Phase 0 — تثبيت خط الأساس المحلي (بوابة، بلا تعديل كود)

قبل أي تعديل، تُعاد القياسات على المرآة بنفس الـRig، لأن أرقام `REPORT.md` مقيسة على الموقع الحي.

```bash
cd /Users/airm2/agent-browser-eval
python3 -m http.server 8766 --directory local-mirror &
node verify-local.mjs
export JQ_BASE=http://127.0.0.1:8766
export BC_OUT_PREFIX=local-          # إلزامي: بدونه تُطمس نتائج الموقع الحي
node bc-run.mjs sweep 0 72
node bc-run.mjs sweep 72 72
node bc-run.mjs sweep 144 72
node bc-run.mjs canonical
node bc-run.mjs iframe
python3 jq-local-baseline.py
python3 jq-verify-claims.py
```

**⚠️ `BC_OUT_PREFIX` ليس تجميلًا**: `bc-run.mjs` يكتب أسماء ثابتة، وبلا البادئة يُكتب فوق `bc-sweep-*.json` و`bc-canonical.json` و`bc-iframe.json` الحية التي بُني عليها `REPORT.md`. ولا تُشغّل `final.sh` على ملفات المرآة: `jq-merge.py` يكتب `bc-sweep-all.json` باسم ثابت.

**مخرج البوابة**: جدول خط أساس محلي لكل معيار في `Success Criteria`. إن انحرف رقم محلي عن رقم التقرير بأكثر من 20%، يُسجَّل الانحراف ويُحدَّث الهدف قبل المتابعة. **لا يبدأ Phase A قبل اعتماد المالك لهذا الجدول.**

### جدول خط الأساس المحلي — مُنتَج 2026-12-04 (Phase 0 اكتمل)

| المقياس | محلي (المرآة) | حي (`REPORT.md`) |
|---|---|---|
| probes / ناجحة / مرفوضة | **793 / 627 (79.1%) / 166 (20.9%)** | 794 / — / — |
| `settle_ms` وسيط (نقرات ناجحة، n=413) | **319.1ms** (p90 326.1) | 319.9ms |
| `interaction_ms` وسيط (سحبات ناجحة، n=174) | **961.4ms** (p90 1039.8) | 962.5ms |
| زمن استدعاء السحب الكامل | 971.1ms (p90 1248.5) | — |
| `target_resolution_ms` وسيط (ناجحة) | **279.8ms** (p90 368) | 2.9ms ملوّث · 285.1 خام · 286.5 معالَج |
| `target_resolution` > 100ms | **53.3%** (220/413) | 37.2% (ملوّث) |
| بصمات raw / neutral / زائفة | **608 / 455 / 153 (25.2%)** | 609 / 457 / 152 |
| نتيجة الإيماءة (وسيط) | **28 بايت** | 28 |
| `openMs` / `snapMs` وسيط | 264.8 / 16.4ms | 450.3 / 20.8ms |
| canonical | **18/19 — `resizable` FAIL** | 18/19 |
| iframe | **6/6** (كلها `main-frame`) | 6/6 |
| SC-005 انتظار إجباري | **لا يُقاس** — صفر رفض؛ الـRig يتهدّى بـ110/دقيقة | 18.6 دقيقة (مشتق لا مقاس) |

**المصدر**: `python3 jq-local-baseline.py` · `python3 jq-verify-claims.py` · `phase0-baseline.log` (21m35s، من `15:55:38Z` إلى `16:17:13Z`) · `local-bc-canonical.json` · `local-bc-iframe.json`. **لا انحراف يتجاوز 20%** في أي مقياس قابل للمقارنة، فالأهداف تبقى كما هي.

## Phase A — عيوب الصحّة (T1، T6)

**الهدف**: إيماءة تُنتج ما طلبه الوكيل، ونقرة لا تعلّق الجلسة.

### A1 — T1: محور السحب القطري

- **الملف**: `extension/handlers/interaction.js` (السطر 23 `DRAG_STEPS`، والأسطر 212-227).
- **التغيير**: بعد `mousePressed` وقبل حلقة الخطوات، أرسل `mouseMoved` إلى نقطة داخل مستطيل العنصر المضغوط (1–2 بكسل عن نقطة الضغط، أو مركز المستطيل إن كان أصغر).
- **اختبار red**: سحب قطري على `.ui-resizable-se` في `resizable/default.html`. **السيناريو القانوني في الـRig يستخدم `dx: 90, dy: 70`** (`jq-scenarios.mjs:35`) لا 90×50، ويؤكّد `width > +40 && height > +30`. اليوم على المرآة: `ok: false` (`local-bc-canonical.json`) — يجب أن يفشل قبل التعديل.
- **اختبار green**: يتغيّر `width` و`height` معًا، و`axis=se`.
- **اختبار حافة**: مقبض مضغوط أصغر من بكسلين؛ وسحب على عنصر لا يقرأ محورًا من `mouseover` (لا يتغيّر سلوكه).
- **الوكيل**: `javascript-pro` (plugins/javascript-typescript).
- **مراجعة**: `code-reviewer` (plugins/comprehensive-review).

**سجل التنفيذ (2026-12-04)**: السبب الجذري ثبت في Chrome حقيقي على المرآة المحلية (§5.1 في [research.md](research.md)): `_mouseStart` في jQuery UI لا يبدأ إلا عند أول حركة بعد الضغط تبعد بكسلًا (`distance: 1`)، وأول خطوة من السحب تخرج من مقبض `se` إلى مقبض مجاور، فيكتب `mouseover` الجار محوره **قبل** أن يقرأ الودجت محوره. الإصلاح: حركة واحدة داخل مستطيل العنصر المضغوط بعد الضغط وقبل حلقة الخطوات، فتشغّل الودجت وهو ما زال على مقبضه.

- **الوحدة الجديدة** `extension/lib/drag-axis.js` (84 سطرًا): `pageMeasure` (داخل الصفحة) و`measureTarget`. نُقلت `pageMeasure` من `trusted-input.js` — وكان عند 600 سطر بالضبط (حدّ البوابة) — لأن القياس صار يُرجع نقطة البداية مع نقطة الهدف. **لا استدعاء صفحة إضافي**: النقطة الداخلية تُحسب في نفس القياس الذي يُرجع نقطة الضغط، فلا تبتلع حلقةُ السحب قياسًا ثانيًا ولا تختلف النقطتان في الزمن.
- **النقطة الداخلية**: بكسل واحد من نقطة الضغط، **داخلًا صارمًا** في مستطيل العنصر (البكسل عند حافته اليسرى/اليمنى ليس له)، وداخل إطار العرض؛ بكسلان إن ضاق العنصر؛ و**لا شيء** إن لم يحتوِ العنصر على نقطة تبعد بكسلًا (مقبض بعرض بكسل واحد) — عندئذ تبدأ الإيماءة على أول خطوة كما كانت قبل الإصلاح.
- **مستطيل العنصر**: في إحداثيات إطار العرض الأعلى؛ تعويض إطار `same-origin` مشتق من `centerOf` (المركز في إحداثيات الإطار الأعلى، والمستطيل في إحداثيات العنصر نفسه، والفرق بينهما هو تعويض الإطار).
- **الموضع**: `extension/handlers/interaction.js` في `dragBetween`: بعد `mousePressed` وقبل حلقة `DRAG_STEPS`، تُرسل `mouseMoved` إلى النقطة الداخلية إن وُجدت. لا يُفحص `drag.data` بعدها (كما في الحلقة) فيبقى مسار السحب الذي يسلّمه Chrome كما هو: أثبت القياس أن Chrome يقبل حركة فأرة بعد `Input.dragIntercepted` بلا خطأ.
- **الاختبارات**: `tests/drag-axis.test.ts` (5 اختبارات) — العقد الذي يفحصه: «أول حركة بعد الضغط تبعد بكسلًا واحدًا على الأقل وتكون داخل العنصر المضغوط». وتوقّعا الاختبارين القائمين في `tests/v3-input.test.ts` تحدّثا (10→11 و2→3) لأن حركة جديدة أضيفت بين الضغط والإفلات؛ وتسلسل `dragenter`/`dragover`/`drop` لم يتغيّر.
- **الأحمر مُثبَت**: بإرجاع الملفات الإنتاجية إلى حالتها قبل العمل (`interaction.js` و`trusted-input.js`، وحذف `drag-axis.js`)، **أربعة** من الاختبارات الخمسة الجديدة تسقط مع الاختبارين المتغيّرين؛ والخامس لا يسقط لأنه **حارس تدهور** (مقبض بعرض بكسل واحد لا يُرسل حركة أصلًا، فسلوكه واحد قبل الإصلاح وبعده). أي: ستّة من سبعة تسقط.
- **مراجعة مستقلة (2026-12-04)**: الحُكم «FAIL — قابل للدمج بعد ثلاثة إصلاحات صغيرة». أُصلحت كلها: حدود المستطيل الصارمة والنقطة الفارغة الصادقة (F1)، وإعادة صياغة التعليقات لتقول ما يقدّمه الكود فعلًا (F2)، وتصحيح ادّعاء الأحمر في هذا السجل (F3). أُخذ أيضًا F4 (قياس واحد بدل قياسين) فسقط خطر انتهاء المهلة الإضافي ونافذة تغيّر التخطيط. تفاصيل F7 وF8 وF9 في [tasks.md](tasks.md).
- **مقاس في Chrome حقيقي على المرآة** (دون لمس متصفح المستخدم): سيناريوهات السحب الخمسة كلها تنجح بالتسلسل الجديد — `draggable`، `droppable`، `sortable`، `slider`، `resizable` (5/5).
- **لم يُقَس بعد**: القياس الميداني عبر الـRig: الامتداد في متصفح المستخدم ما زال يبني قبل الإصلاح (عامل الخدمة لا يُعيد قراءة الملفات ما دام متصلًا؛ والدليل: صفحة مسجِّلة لم ترَ الحركة الداخلية). انظر بند T013 في [tasks.md](tasks.md).

### A2 — T6: حماية من الطباعة الأصلية

- **لا حماية اليوم**: `grep -rn "printRequested\|beforeprint\|execCommand" extension/ mcp-server/src/` يُرجع **صفر** نتائج. `browser_handle_dialog` يغطي `alert`/`confirm`/`prompt` فقط.
- **⚠️ `Page.printRequested` غير موجود**: فحص بروتوكول CDP v1.3 الكامل (53 نطاقًا، 210 حدثًا، 598 أمرًا) يُظهر **صفر** حدث يحمل «print» في اسمه. نطاق `Page` فيه 28 حدثًا، none للطباعة. الأمر الوحيد المتعلق `Page.printToPDF` وهو أمر لا حدث. `beforeprint` حدث DOM يُطلَق **بعد** بدء الطلب، فلا يُلغي الإرسال المعلّق. **لا تُبنَ الآلية على حدث CDP.** انظر [research.md](research.md) §3.3.
- **الملفات**: `extension/lib/cdp-session.js:367-380` (مستمع `chrome.debugger.onEvent` — للرجوع إليه في التوسع) و`extension/lib/trusted-input.js` (`inputSession`) **ووحدة حقن جديدة**.
- **التصميم — حارس محقون**: اعترض `window.print` و`document.execCommand('print'|'printpreview'|'saveas')` في الصفحة، وسجّل الطلب، وأرجع دون فتح النافذة الأصلية — مع تمرير كل أوامر `execCommand` الأخرى إلى التنفيذ الأصلي. هذه الطريقة **مثبتة**: `jq-lib.js:10-29` في Rig القياس استخدمتها وأبقت المسح دون تعليق.
- **المقايضة الصريحة**: الحارس يغيّر سلوك الصفحة — الطباعة تصبح طلبًا مُسجَّلًا لا نافذة أصلية. وهي المقايضة نفسها التي يقبلها `browser_handle_dialog` للنوافذ. البديل (فحص `onclick` قبل النقر) هشّ ولا يغطي المستدعين غير المباشرين.
- **لا أثر على البصمات**: الحارس يعدّل دوالًا ولا يحقن عنصرًا في DOM، فلا يضيف تغييرات زائفة إلى بصمة `[id]` الخام (بخلاف المؤشر — §3.4).
- **قرار المالك — معتمد (2026-12-04): الإبلاغ**، أي سطر في نتيجة الإيماءة مثل `dialog:` اليوم. كان البديل رفض الإيماءة بخطأ واضح؛ سُجّل أن التبديل إليه تغيير صغير (يتحوّل السطر إلى `error` في نفس الموضع).
- **اختبار red**: نقرة على زر Print في `controlgroup/toolbar.html` تعلّق حتى المهلة. **ملاحظة على المدة**: `REPORT.md:228` يثبت 20 ثانية لـ`agent-browser` ويقول إن `browser-controller` علّق «كذلك» **بلا مدة**؛ فلا يُدَّعى 20 ثانية لـbc حتى يُقاس.
- **اختبار green**: الإيماءة تُرجع خلال ≤ 2 ثانية، ونتيجتها تُبلّغ عن طلب الطباعة.
- **اختبارات حافة**: مسار `alert`/`confirm`/`prompt` لم يتغيّر؛ صفحة لا تطبع لا يتأثر زمن نقرتها؛ أوامر `execCommand` الأخرى (`bold`، `undo`…) تصل الصفحة.
- **الوكيل**: `frontend-security-coder` (plugins/frontend-mobile-security) للتغيير، `security-auditor` (plugins/comprehensive-review) للمراجعة.

**سجل التنفيذ (2026-12-04)**: الوحدة الجديدة `extension/lib/print-guard.js` (`installPrintGuardInPage` + `readPrintRequestsInPage` + `printGuard` + `printRequestTracker` + `printRequestLine`)، والتوصيل في `trusted-input.js` (`inputSession` يغلّف مرسِل الإدخال بـ`printGuard`، ومُرسِل منتقي الملفات يبقى خامًا)، وسطر الإبلاغ في `interaction.js` (click وtype وdrag وhover) و`interaction-advanced.js` (fill) و`inspection.js` (scroll). **الجسر**: السمة `data-bc-print` على `<html>`، **في كل الإطارات** (`safeExecAll` في `page-exec.js`). **التوقيت**: التثبيت قبل أول إرسال، والقراءة مرّتين (بعد الإرسال وبعد التهدئة) يدمجهما المتتبّع. **الاختبارات**: `tests/print-guard.test.ts` (23 اختبارًا)؛ المجموعة الكاملة 3258 خضراء.

**قاعدة تعلّمها هذا البند**: الدالة التي تُحقَن في الصفحة تُحقَن **بنصّها** (`func.toString()`)، فعالم الصفحة لا يملك أي رابط من وحدة الامتداد. أول تنفيذ ربط `PRINT_COMMANDS` (ثابت على مستوى الوحدة) داخل الدالة المحقونة، فكان كل `document.execCommand(...)` بعد التثبيت يرمي `ReferenceError` في الصفحة — عيب لا يظهر في الاختبارات التي تنادي الدالة في Node. القاعدة مطابقةً لما يقوله `pageLocate` في `trusted-input.js` («Kept self-contained: it is serialized into the page by chrome.scripting»). الاختبار الحارس الآن ينفّذ `installPrintGuardInPage.toString()` في نطاق نظيف.

**تغطية أوسع بعد المراجعة المستقلة الأولى**: الإطارات (الحارس والقراءة في كل إطار — لأن الامتداد ينقر داخل إطارات same-origin)، وسطر الإبلاغ في hover وscroll، وقائمة مصادر مسموحة (الصفحة تكتب السمة بنفسها، فلا يُبلَّغ إلا ما يمكن أن يسجّله حارس)، وحدّ لعدد الطلبات المعلّقة. التفاصيل في [research.md](research.md) §3.7.

**لم يُقَس بعد**: «≤ 2 ثانية» على Chrome حقيقي (SC-006)، وتكلفة الاستدعاءات الإضافية لكل إيماءة.

**بوابة Phase A**: `SC-001` محقّق (`resizable` ينجح في الوضع الدلالي)، و`SC-006` محقّق (نقرة الطباعة تُرجع خلال ≤ 2 ثانية وتُبلّغ عن طلب الطباعة)، و`SC-010` محقّق (المجموعة الكاملة خضراء بلا انحدار)، ومراجعة مستقلة. **ثم دمج.**

## Phase B — زمن الإيماءة (T2، T3، T8، T9)

**الهدف**: إزالة الزمن المدفوع بلا أثر. أكبر مكسب متوقع في هذه الميزة كلها.

### B1 — T2: تهدئة تكيّفية

- **الملف**: `extension/handlers/interaction.js` (السطر 25 `SETTLE_MS`، والأسطر 85-95 `settle()`).
- **التغيير**: اجعلها تكيّفية — راقب `Page.frameStoppedLoading` وهدوء الشبكة، أو انتظر إطارين (`requestAnimationFrame`) ثم أعد، بسقف 300ms. أضف معاملًا `settle` بقيم `'fast'` و`'full'` و`'none'` (لا `0`).
- **آلية الرصد المتاحة**: `settle()` اليوم يستطلع `chrome.tabs.get` و`getOpenDialog` كل 25ms ولا يشترك في أحداث CDP (`interaction.js:85-95`). `subscribeCdpEvents(tabId, cb)` مُصدَّر من `extension/lib/cdp-session.js` ومستخدم في `trusted-input.js:476`، و`watchMainFrame` من `main-frame.js` (مستورد أصلًا في `interaction.js:17`) يعطي `facts.started` عند أول طلب main_frame. فإشارة «بدأت ملاحة» متاحة بلا حدث CDP جديد؛ أما `Page.frameStoppedLoading` فيتطلب اشتراكًا جديدًا.
- **اختبار red**: `settle_ms` وسيط 319.9ms على نقرة لا تُحدث ملاحة ولا نافذة.
- **اختبار green**: وسيط ≤ 60ms، مع سقف 300ms محترم.
- **اختبارات حافة**: نقرة تُحدث ملاحة **تُرصد قبل أول إشارة هدوء** تُرجع فورًا بـ`navigated: <url>` كما اليوم؛ ملاحة تبدأ بعد الخروج المبكر **لا تُبلَّغ** (فرق سلوكي مقصود يغطّيه `settle: 'full'`)؛ صفحة بطيئة لا تتجاوز السقف؛ `settle: 'full'` يعطي الانتظار الكامل.
- **خطر**: كسر صفحة تحتاج الـ300ms كاملة. لذلك `settle: 'full'` إلزامي، والافتراضي يجب أن يُختبر على كل صفحات المرآة الـ136.
- **الوكيل**: `performance-engineer` (plugins/observability-monitoring).

### B2 — T3: فصل الانزلاق التجميلي عن الوظيفي

- **الملفات**: `extension/lib/page-dom.js:1093` (مدة الانزلاق) و`extension/lib/trusted-input.js:398-414` (`locatePointer`).
- **التغيير**: حرّك المؤشر بصريًا دون تأخير خطوات CDP، أو اخفض السقف إلى ≤150ms، أو أضف مفتاح تعطيل.
- **قيد صلب**: إعادة القياس بعد الانزلاق تبقى. هي التي تمنع النقر في موضع قديم بعد تحوّل التخطيط.
- **اختبار red**: `interaction_ms` وسيط **961.4ms** (p90 1039.8ms)، و`target_resolution_ms` للنقرات الناجحة وسيط **279.8ms** وp90 **368ms**، و53.3% منها تتجاوز 100ms.
- **اختبار green**: وسيط السحب ≤ 450ms، ووسيط `target_resolution_ms` ≤ 60ms، وp90 ≤ 120ms.
- **اختبار حافة**: هدف يتحرك أثناء الانزلاق — لا يُنقر في موضعه القديم.
- **الوكيل**: `performance-engineer`، ومراجعة `javascript-pro`.

### B3 — T8: screencast للتبويبات الخلفية فقط

- **الملف**: `extension/lib/drag-input.js:74-85` (`withFrames`) — **وثلاثة مواضع استدعاء**: `interaction.js:157` (`mouseMoved` للـhover)، `interaction.js:212` (السحب)، `inspection.js:171` (مسار الفحص). البوابة تُطبَّق في `withFrames` نفسه لا في السحب وحده، وإلا بقي مساران يرسلان screencast في تبويب مرئي. ومسار `inspection.js:171` قراره مستقل: قد يحتاج الإطارات لسبب مختلف.
- **ما يقوله تعليق الكود**: «A background tab draws no frames, and Chrome holds each mouse move for the next frame: about 1 s per move **once the tab has been hidden a few seconds**, so a drag took 7 s or timed out.»
- **التغيير**: ابدأ `Page.startScreencast` فقط عندما `document.visibilityState === 'hidden'`.
- **ثلاثة قيود تنقصها الصياغة الأولى**:
  1. `withFrames` يعمل في سياق الامتداد، ولا `document` للصفحة هناك. قراءة `visibilityState` تحتاج تقييمًا داخل الصفحة، وهذا استدعاء إضافي قبل كل سحب.
  2. التدهور يبدأ بعد «بضع ثوانٍ» من الإخفاء لا فوره، فالبوابة على `hidden` تبدأ screencast أبكر من الحاجة في أول ثوانٍ — مقبول، لكنه ليس مثاليًا.
  3. **الأخطر**: تبويب `visibilityState === 'visible'` قد يبقى مخنوق الإطارات (نافذة مصغّرة أو محجوبة). البوابة على `visibilityState` وحده قد تُرجع انحدارًا في هذه الحالة.
- **اختبار red**: `startScreencast` يُرسل في تبويب مرئي.
- **اختبار green**: صفر في تبويب مرئي، و كما اليوم في تبويب خلفي.
- **اختبارات حافة**: تبويب يصبح مخفيًا أثناء السحب — يستمر دون تعليق؛ تبويب مرئي في نافذة مصغّرة — لا انحدار في زمن السحب.
- **خطر**: سحب التبويب الخلفي يعتمد على screencast. لا انحدار في زمن السحب الخلفي. إن تعذّر إثبات حالة النافذة المصغّرة، يُبقى screencast افتراضيًا ويُضاف مفتاح تعطيل بدل البوابة.
- **الوكيل**: `javascript-pro`.

### B4 — T9: `settle: 'none'` داخل الدفعة

- **الملفات**: `mcp-server/src/tools/batch.ts` + `extension/handlers/interaction.js`.
- **ملاحظة**: `batch.ts` لا يعرف `settle` اليوم (فحص `grep` يُرجع لا شيء)، فالمطلوب معامل جديد لا تعديل قائم.
- **التغيير**: أضف `settle: 'none'` لخطوة الدفعة. تهدئة الخطوة الأولى وأي خطوة تُحدث ملاحة تبقى افتراضية.
- **قيد القانون 1**: `settle` يُعرَّف مرة واحدة ويُشتق منه الموضعان، مع اختبار يثبت اتفاقهما.
- **اختبار red**: دفعة ثلاث نقرات 2842.9ms مقابل 1677.9ms زمنًا فرادى.
- **⚠️ لا خط أساس محلي**: `bc-batch.mjs` مفقود (`bc-run.mjs:7` يشير إليه)، فأرقام `REPORT.md` لا تُعاد إنتاجها. كتابة سكربت الدفعة **شرط لاختبار red** لا تفصيل تنفيذي.
- **اختبار green**: الزمن الداخلي للدفعة ≤ مجموع الأزمنة الفردية.
- **الوكيل**: `typescript-pro` (plugins/javascript-typescript).

**بوابة Phase B**: كل أهداف `SC-002` و`SC-003` و`SC-008` و`SC-009` مقاسة على المرآة، و`SC-010` محقّق (لا انحدار في أزمنة التبويب الخلفي ولا في المجموعة الكاملة)، ومراجعة مستقلة. **ثم دمج.**

## Phase C — نظافة DOM (T4)

### C1 — T4: المؤشر المحقون لا يلوّث بصمة الصفحة

- **الملفات**: `extension/lib/page-dom.js:1012` (`CURSOR_ID`) و`:1018` (الإنشاء) و`:1071` (البحث) و`:56-64` (`EXTENSION_IDS` + `isExtensionNode`) و`:970` (فلتر النص) · **`extension/lib/overlay.js` 255، 329، 492، 526، 549** (خمسة مواضع `getElementById` للمؤشر) · `extension/lib/overlay.js:263` (`__bc-lock-shield` — **لا يُغيَّر**).
- **قيد حاسم — لا يُسقَط المعرّف بلا تحديث الاستبعاد**: `find` و`snapshot` و`text` تستبعد عناصر الامتداد **بالمعرّف** عبر `isExtensionNode` (`page-dom.js:56-64`) والفلتر في `:970`. إسقاط `id` المؤشر أو نقله إلى Shadow DOM يُرجع `false` من `isExtensionNode`، فيدخل المؤشر في نتائج `find` و`snapshot` و`text` — انحدار أسوأ من المشكلة نفسها. **أي تغيير على المعرّف يجب أن يحدّث `isExtensionNode` والفلتر في `:970` والمواضع السبعة للمؤشر (اثنان في `page-dom.js` وخمسة في `overlay.js`) في التعديل نفسه.**
- **ما الذي يتلوّث فعلًا**: `browser-controller` نفسه لا يتلوّث. التلوّث يقع في تحقّق **خارجي** — وكيل يقرأ `document.querySelectorAll('[id]')` عبر `browser_evaluate` ويقارن المستطيلات. المؤشر لا يغيّر المعرّف، بل يغيّر **مستطيل** العنصر الحامل له.
- **التغيير**: انقل المؤشر إلى وسم خارج فضاء الصفحة (`data-bc-cursor`) **مع** تحديث `isExtensionNode` والفلتر في `:970` ليطابقاه، وتحديث المواضع السبعة (`page-dom.js:1018`، `:1071`، و`overlay.js` 255، 329، 492، 526، 549). **وأبقِ معرّف الدرع `__bc-lock-shield` كما هو** — هو لا يلوّث البصمة (§3.4). **لا يوجد خيار ثانٍ**: «إبقاء المعرّفين» لا يحقّق SC-004 لأن مستطيل المؤشر يبقى داخل مسح `[id]`.
- **اختبار red**: نقرة على `button/default.html` لا تغيّر الصفحة، لكن بصمة `[id]` الخام تتغيّر. محليًا: **608 مقابل 455** — **153** تغييرًا زائفًا، 84 منها على أول إيماءة في الصفحة. مُثبَت أيضًا بالتجربة المباشرة (§3.4): بعد أول نقرة تتغيّر الخام ولا تتغيّر المحايدة.
- **اختبار green**: بصمة `[id]` الخام == المحايدة على كل صفحات المسح، **و** المؤشر ما زال مستبعدًا من `find` و`snapshot` و`text`.
- **اختبارات حافة**: الدرع يحتفظ بمعرّفه الداخلي؛ عنصر الصفحة الحقيقي يحمل `id` ويبقى كما هو؛ عنصر داخل shadow root يصل إلى الـhost عبر `parentNode.host` ولا يتسرّب.
- **اختبارات تتأثر**: `tests/agent-cursor.test.ts:32` (يطابق `el.id === '__bc-agent-cursor'`) و`tests/extension-session-roster.test.ts:124` (يطابق النص المحقون) — تعديلهما بقدر ما تغيّر المواصفة السلوك الذي يفحصه فقط، مع مرجع المواصفة ومراجعة مستقلة (المادة 16 من الدستور المقترح). **اختبارات الدرع الستة لا تتأثر** لأن معرّف الدرع لا يتغيّر: `tests/extension-shield.test.ts`، `tests/wp2b-overlay.test.ts`، `tests/wp2a-click-actionability.test.ts`، `tests/v3-shot.test.ts`، `tests/wpf1-controls.test.ts`، `tests/wp1-find-snapshot.test.ts`. ويبقى `docs/audit/inventory-extension.md:558` متقادمًا بعد التعديل فيُحدَّث.
- **خطر**: هذا البند معزول في مرحلته لأنه يمسّ آلية استبعاد قائمة، لا مجرّد عنصر محقون.
- **الوكيل**: `frontend-security-coder`، ومراجعة `architect-reviewer` (plugins/comprehensive-review).

**بوابة Phase C**: `SC-004` محقّق، و`SC-010` محقّق (اختبارات `overlay.js` القائمة خضراء بلا انحدار)، ومراجعة مستقلة. **ثم دمج.**

## Phase D — سطح الاستدعاء والتوكنز (T5، T7)

### D1 — T5: حدّ المعدل

- **الملف**: `mcp-server/src/daemon.ts:103` (`RATE_LIMIT_PER_MIN = envInt('BC_RATE_LIMIT_PER_MIN', 120, 0)`).
- **التغيير**: ارفع الافتراضي، أو اجعله لكل أداة، أو أضف ميزانية واعية بالدفعة. `0` يبقى تعطيلًا صريحًا.
- **قرار معتمد (T081)**: `600`. لكن التعليق في الكود يذكر أن 120/دقيقة «سخي للاستخدام العادي ويوقف الحلقات الهاربة سريعًا» — رفعها يضعف هذه الحماية، فهي ليست قرارًا تقنيًا فقط. **والأثر لم يُقَس**: الـRig يتهدّى بنفسه بـ110/دقيقة (`bc-driver.mjs:20-31`) فصفر رفض في الحي والمحلي (§3.5). القياس الصحيح: ارفع `BC_BUDGET` إلى 600 وأعد التشغيل على 120 ثم 600.
- **اختبار red**: مسح 216 صفحة (2234 استدعاء) **مع `BC_BUDGET=600`** على حدّ 120 → رفض `RATE_LIMITED` متكرر.
- **اختبار green**: نفس المسح على حدّ 600 → **صفر رفض**، وأرضية الحدّ النظرية 3.7 دقيقة. **بلا رفع `BC_BUDGET` لا يوجد اختبار أصلًا.**
- **اختبارات حافة**: الرفض يبقى في ~1ms بالرسالة نفسها؛ `BC_RATE_LIMIT_PER_MIN=0` يعطّل الحدّ؛ حلقة نقرات لا نهائية تظل محمية.
- **الوكيل**: `typescript-pro`، ومراجعة `security-auditor`.

### D2 — T7: نتيجة إيماءة مختصرة

- **الملفات**: `extension/handlers/interaction.js:101-113` (`inputResult`) و`interaction.js:318` (موضع استدعاء النقرة) و`mcp-server/src/tools/action-support.ts:326-332` (`actionHandler`) ومخطط الأداة.
- **آلية اليوم**: النتيجة مصفوفة أسطر لا سطر واحد — `clicked <label>`، ثم `via label` اختياريًا، ثم `outsideLines(loc)`، ثم `downloaded`، ثم ما أضافته التهدئة (`navigated:` أو `dialog:`)، ثم `notes`. الوسيط 28 حرفًا يأتي من تراكم هذه الأسطر.
- **التغيير**: `brief: true` يعني إرجاع `out[0]` فقط — سطر الإيماءة وحده.
- **قيد**: `actionHandler` يفكّك `{ expect, observe, rejectTarget, ...actionParams }`، فـ`brief` يمرّ عبر الباقي إلى الامتداد. لكن مخطط `.strict()` هو البوابة، فإضافة المخطط إلزامية وإلا رُفضت كل نقرة تمرّره.
- **قرار معتمد (T091)**: `brief` **اختياري** (`default: false`)، لأن الشكل المطوّل هو ما يقرأه الوكلاء اليوم.
- **اختبار red**: نتيجة نقرة وسيط 28 حرفًا.
- **اختبار green**: مع `brief: true` ≤ 10.
- **اختبارات حافة**: بلا `brief` يبقى الشكل المطوّل؛ التفاصيل متاحة عند الطلب.
- **الوكيل**: `javascript-pro`.

**بوابة Phase D**: `SC-005` و`SC-007` محقّقان، و`SC-010` محقّق (المجموعة الكاملة خضراء بلا انحدار)، ومراجعة مستقلة. **ثم دمج.**

## الوكلاء (wshobson/agents) — خطوة اختيارية

الخطة تُسمّي الوكيل لكل مهمة. التثبيت اختياري ولم يُنفَّذ.

| الوكيل | الإضافة | يُستخدم في |
|---|---|---|
| `javascript-pro` | `javascript-typescript` | A1، B3، D2 |
| `typescript-pro` | `javascript-typescript` | B4، D1 |
| `performance-engineer` | `observability-monitoring` | B1، B2 |
| `frontend-security-coder` | `frontend-mobile-security` | A2، C |
| `code-reviewer` | `comprehensive-review` | مراجعة A1 |
| `security-auditor` | `comprehensive-review` | مراجعة A2، D1 |
| `architect-reviewer` | `comprehensive-review` | مراجعة C |
| `test-automator` | `codebase-cleanup` | اختبارات الانحدار لكل بند |
| `tdd-orchestrator` | `backend-development` | ضبط دورة red-green |
| `debugger` | `error-debugging` | عند فشل اختبار غير متوقع |

**مسار التثبيت المرجعي (Claude Code):**

```text
/plugin marketplace add wshobson/agents
/plugin install javascript-typescript@claude-code-workflows
/plugin install observability-monitoring@claude-code-workflows
/plugin install comprehensive-review@claude-code-workflows
/plugin install frontend-mobile-security@claude-code-workflows
/plugin install codebase-cleanup@claude-code-workflows
/plugin install backend-development@claude-code-workflows
/plugin install error-debugging@claude-code-workflows
```

**قيد موثّق**: `wshobson/agents` يوثّق مسارات تثبيت لـClaude Code وCodex CLI وCursor وOpenCode وAntigravity CLI وCopilot وPi. MiniMax Code ليس منها، فمسار التثبيت لهذا الـharness غير موثّق من ذلك المستودع. البديل في هذا الـharness إنشاء وكلاء محليين بالأدوار نفسها عبر `create-agent`. لم يُختبر أي من المسارين.

## منهجية التنفيذ (obra/superpowers)

1. `using-git-worktrees` — فرع معزول لكل مرحلة، وخط أساس اختبارات نظيف قبل البدء.
2. `test-driven-development` — لكل بند: اختبار يفشل، تعديل، اختبار ينجح. يُحذف أي كود كُتب قبل اختباره.
3. `requesting-code-review` — بين المهام، بمراجعة مستقلة عن المنفذ.
4. `verification-before-completion` — لا ادعاء إنجاز بلا مخرج أمر حديث.
5. `finishing-a-development-branch` — بعد كل مرحلة: تحقق، ثم قرار دمج.

**قاعدة الأدلة**: كل رقم في تقرير الإنجاز يأتي من أمر شُغّل في تلك الجلسة. لا يُنقل رقم من `REPORT.md` ولا من هذه الخطة.

## خارج النطاق

- تعديل كود طرف ثالث (jQuery UI، agent-browser).
- إضافة اعتماد أو ترقية حزمة.
- أي تغيير في Credential Vault أو Site Knowledge أو Portable Vault Backup.
- تثبيت إضافات `wshobson/agents` أو `superpowers` (خطوة اختيارية للمالك).
- نقل Rig القياس أو المرآة إلى داخل المستودع.
- `smoke:real-chrome` على profile المستخدم.

## القرارات المعتمدة (2026-12-04)

اعتمد المالك تفويض هذه القرارات. كل قرار يحمل سببه. `T006` اكتمل شرطه (Phase 0 أنتج الجدول) وينتظر توقيع المالك.

| # | البند | القرار | السبب |
|---|---|---|---|
| T037 | افتراضي `settle` | **`fast`**، مشروطًا بنجاح T036 على صفحات المرآة الـ136 | مصدر المكسب كله (319.9ms ← هدف ≤60ms). `full` يبقى متاحًا دائمًا، فأي صفحة تتراجع تُستدعى بـ`settle: 'full'` والافتراضي لا يتغيّر |
| T054 | بديل screencast | **مُلتزَم به مسبقًا**: إن تعذّر إثبات T053، يُبقى screencast افتراضيًا ويُضاف مفتاح تعطيل، ولا تُشحن بوابة `visibilityState` غير المُثبَتة | لا تُشحن بوابة تُرجع انحدارًا في حالة لم تُختبر (نافذة مصغّرة/محجوبة) |
| T081 | حدّ المعدل | **600**، مع بقاء `0` تعطيلًا صريحًا | أرضية الحدّ النظرية 2234 ÷ 600 = 3.7 دقيقة مقابل 18.6 عند 120. **الأثر لم يُقَس بعد**: الـRig يتهدّى بـ110/دقيقة فصفر رفض (§3.5)؛ القياس يتطلب رفع `BC_BUDGET`. 10 استدعاء/ثانية توقف حلقة هاربة خلال ثوانٍ |
| T082 | مستوى المخاطرة لـT5 | **`CONTROLLED`** | حدّ المعدل خنق موارد لا حدّ صلاحيات. العميل المقترن يملك أصلًا تحكمًا غير معزول (SECURITY.md)، فرفع الحدّ لا يوسّع حدود الثقة. للمالك رفعه إلى `CRITICAL` |
| T091 | `brief` | **اختياري** (`default: false`) | لا وكيل يعتمد الاختصار اليوم. تغيير الشكل الافتراضي كسرٌ لمستدعٍ يحلّل النتائج، مقابل مكسب توكنز في بند P3 — صفقة سيئة |

**T006 — خط الأساس المحلي**: Phase 0 اكتمل (21m35s) والجدول مُنتَج في §Phase 0 أعلاه؛ **بانتظار اعتماد المالك**. الأدلة في `/Users/airm2/agent-browser-eval`: `phase0-baseline.log`، `verify-local-phase0.json`، `local-bc-sweep-{0,72,144}.json`، `local-bc-canonical.json`، `local-bc-iframe.json`، و`jq-local-baseline.py` و`jq-verify-claims.py`.
