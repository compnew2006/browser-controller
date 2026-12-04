# عقد: معاملات الأدوات الجديدة

**Feature**: `012-interaction-fidelity-and-latency` · **Date**: 2026-12-04
**نوع العقد**: JSON Schema لمعاملات الأدوات (المادة 6 من الدستور المقترح).
**الحالة**: مقترح — لم يُنفَّذ. لا تُكتب الميزة قبل اعتماد عقدها.

## 1. وقائع من المصدر (تحقّق مباشر، `HEAD` = `585a43c`)

- `mcp-server/src/tools/action-support.ts:209-215` — `actionOptionsShape` = `{ observe?: 'diff', expect?: { urlIncludes?, textIncludes? } }`.
- `action-support.ts` يُستورد في `click.ts` و`type.ts` و`fill.ts`.
- مخططات `browser_click` (`click.ts:21`) و`browser_type` (`type.ts:18`) و`browser_fill` (`fill.ts:143`) كلها **`.strict()`**. أي معامل غير معلن يُرفض بـ`INVALID_ARGUMENT`.
- `mcp-server/src/tools/batch.ts:285` — خطوة الدفعة `params: z.record(z.string(), z.unknown()).optional()`. أي معامل يمرّ إلى الأداة الداخلية دون تحقق من الدفعة.

**نتيجتان للعقد:**

1. إضافة `settle` أو `brief` **إلزامية في المخطط**، وإلا فشلت كل نقرة تمرّره. إضافة معامل اختياري لا تكسر مستدعيًا لا يمرّره.
2. خطوة الدفعة **لا تحتاج تعديل مخطط** ليمرّ `settle`؛ تحتاج الأداة الداخلية أن تقبله. لكن هذا يعني أن `settle` يُعرَّف في موضعين منطقيين (الإيماءة، خطوة الدفعة) — وهذا بالضبط ما يحذر منه القانون 1 في `docs/lessons.md`. الحل: تعريف واحد في `actionOptionsShape`، واختبار يثبت أن خطوة الدفعة والأداة المباشرة تتفقان عليه.

## 2. `settle` — التهدئة (T2، T9)

يُضاف إلى `actionOptionsShape`، فيسري على `browser_click` و`browser_type` و`browser_fill`.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "settle",
  "title": "settle",
  "description": "How long an input may take to show a navigation or a dialog before the result is reported.",
  "type": "string",
  "enum": ["fast", "full", "none"],
  "default": "fast"
}
```

**`default: "fast"` — معتمد (T037)**، مشروطًا بنجاح T036 على صفحات المرآة الـ136. `full` يبقى متاحًا دائمًا: أي صفحة تتراجع تُستدعى بـ`settle: 'full'` والافتراضي لا يتغيّر. لا يُثبَّت في المخطط قبل T036.

| القيمة | السلوك | يُستخدم في |
|---|---|---|
| `"fast"` (الافتراضي المعتمد) | تهدئة تكيّفية: أول إشارة ملاحة أو نافذة أو إطارين أو هدوء شبكة، بسقف 300ms | الإيماءة المباشرة |
| `"full"` | الانتظار الكامل 300ms كما اليوم | من يحتاج السلوك القديم، وأي صفحة تتراجع في T036 |
| `"none"` | بلا تهدئة | خطوة دفعة متتابعة (T9) |

**لماذا `none` نصًا لا `0` رقمًا**: `settle: 0` يلتبس مع «صفر مللي ثانية» فيبقى سلوكًا غير محدد. النص أصرح. **وهذا هو التعريف المعتمد في كل الوثائق**: `spec.md` FR-002 و`plan.md` B1 كانا يكتبان `0` رقمًا وقد صُحّحا إلى `none` — المخططات `.strict()` ترفض أحد التعريفين، فلا يجوز وجودهما معًا.

**ما يلزم قبل تثبيت الافتراضي**:
- `settle: 'full'` متاح دائمًا.
- اختبار على صفحات المرآة الـ136 كلها (T036).
- قرار المالك: **محسوم** — افتراضي `"fast"`، والهروب عبر `'full'` لكل صفحة تتراجع.

## 3. `brief` — نتيجة الإيماءة (T7)

يُضاف إلى `actionOptionsShape`.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "brief",
  "title": "brief",
  "description": "Return only the first line of the gesture result.",
  "type": "boolean",
  "default": false
}
```

`default: false` — **معتمد (T091): اختياري**. يُبقي الشكل المطوّل، فلا ينكسر وكيل يقرأه اليوم. لا وكيل يعتمد الاختصار الآن، وتغيير الشكل الافتراضي كسرٌ لمستدعٍ يحلّل النتائج مقابل مكسب توكنز في بند P3.

**آلية التنفيذ**: `inputResult(lines, settled, data, notes)` في `extension/handlers/interaction.js:101-113` يبني `out = [...lines]` ثم يضيف `navigated:` ثم `dialog:` ثم `notes`، ويُرجع `text: out.join('\n')`. `brief: true` يعني `text: out[0]` — سطر الإيماءة وحده.

**مسار التمرير**: `actionHandler` في `mcp-server/src/tools/action-support.ts:332` يفكّك `const { expect, observe, rejectTarget, ...actionParams } = params;`، فـ`brief` يصل الامتداد عبر الباقي دون تعديل في `actionHandler`. البوابة الوحيدة هي مخطط `.strict()`.

## 4. `BC_RATE_LIMIT_PER_MIN` (T5)

متغير بيئة، لا معامل أداة. `mcp-server/src/daemon.ts:103`:

```ts
const RATE_LIMIT_PER_MIN = envInt('BC_RATE_LIMIT_PER_MIN', 120, 0);
```

| الخاصية | القيمة |
|---|---|
| الحدّ الأدنى | `0` (تعطيل، موثّق للاختبارات والمستخدمين المتقدمين) |
| الافتراضي اليوم | `120` |
| الافتراضي المعتمد | `600` (T081) — أرضية الحدّ النظرية 2234 ÷ 600 = 3.7 دقيقة مقابل 18.6 عند 120 |
| النافذة | `60_000` ms ثابتة لا منزلقة (كما في الكود) |

**قيد**: التعليق في الكود يذكر أن 120/دقيقة «سخي للاستخدام العادي ويوقف الحلقات الهاربة سريعًا». رفعها يضعف هذه الحماية، فهي ليست قرارًا تقنيًا فقط. القرار المعتمد يبقي `0` تعطيلًا صريحًا، ويُبقي آلية الرفض (`RATE_LIMITED` مع ثوانٍ للإعادة) دون تغيير، و10 استدعاء/ثانية تظل توقف حلقة هاربة خلال ثوانٍ. مستوى المخاطرة المعتمد `CONTROLLED` (T082).

**⚠️ الأثر لم يُقَس**: `bc-driver.mjs:20-31` يتهدّى بنفسه بـ`BC_BUDGET=110` استدعاء/دقيقة، فلا يبلغ حدّ الـ120 أصلًا: **صفر رفض** في المسح الحي والمحلي. قياس أثر الرفع يتطلب رفع `BC_BUDGET` — انظر [research.md](../research.md) §3.5.

## 4.1 نتيجة الإيماءة — سطر الطباعة (T6)

لا معامل جديد. الحارس المحقون يعترض `window.print` و`document.execCommand('print'|'printpreview'|'saveas')` في الصفحة، ويُسجّل الطلب، ويُرجع دون فتح النافذة الأصلية، مع تمرير كل أوامر `execCommand` الأخرى إلى التنفيذ الأصلي (`jq-lib.js:10-29`). **لا حدث CDP**: `Page.printRequested` غير موجود في CDP v1.3.

**شكل النتيجة (قرار المالك معلّق)**: المقترح سطر في نتيجة الإيماءة يشبه `dialog:` اليوم — `print: requested (window.print)` أو `print: requested (execCommand:print)` — يُضاف في `inputResult` (`interaction.js:101-113`) قبل `notes`. البديل رفض الإيماءة بخطأ واضح. **لا يُثبَّت أحدهما قبل قرار المالك.**

**لا أثر على البصمات**: الحارس لا يحقن عنصرًا في DOM، فلا يضيف تغييرات زائفة إلى بصمة `[id]` الخام.

## 5. ما لا يتغيّر في العقد

- `observe` و`expect` كما هما.
- `tabId` رقمًا لا نصًا (45 خطوة رُفضت في 1.8ms بـ`INVALID_ARGUMENT: tabId: expected number, received string` في القياس).
- `browser_batch`: `actions[].params` يبقى `record` حرًّا؛ `onError` و`timings` و`maxChars` و`preflight` دون تغيير.
- مسار `browser_handle_dialog` لـ`alert`/`confirm`/`prompt` دون تغيير (T6 يضيف حماية طباعة، لا يبدّل المسار القائم).

## 6. اختبارات العقد المطلوبة

| الاختبار | يثبت |
|---|---|
| `settle` مقبول في `browser_click`/`browser_type`/`browser_fill` | إضافة المخطط |
| `settle` مرفوض بقيمة خارج `enum` | صرامة المخطط |
| خطوة دفعة تمرّر `settle` إلى الأداة الداخلية | اتفاق الموضعين (القانون 1) |
| `brief: false` يُرجع الشكل المطوّل الحالي | لا كسر للمستدعين |
| `brief: true` يُرجع السطر الأول فقط | SC-007 |
| `BC_RATE_LIMIT_PER_MIN=0` يعطّل الحدّ | بقاء التعطيل الصريح |
| الرفض يبقى `RATE_LIMITED` بالرسالة نفسها | بقاء آلية الحماية |
| `settle: 'none'` مقبول في خطوة الدفعة ويمرّ إلى الأداة الداخلية | اتفاق الموضعين (القانون 1) |
| `settle: 0` مرفوض (خارج `enum`) | لا التباس مع «صفر مللي ثانية» |
| نقرة طباعة تُرجع خلال ≤ 2 ثانية ونتيجتها تُبلّغ عن الطلب | SC-006 (بقرار المالك) |
| أوامر `execCommand` الأخرى (`bold`، `undo`) تصل الصفحة | لا كسر لسلوك الصفحة |
