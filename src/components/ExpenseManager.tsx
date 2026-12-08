"use client";

import { ChangeEvent, FormEvent, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase-client";
import { formatDisplayAmount as formatMoney } from "@/lib/display-money";
import { DateInput, MonthInput } from "@/components/DateInputs";
import { ExpenseCategorySettingsModal } from "@/components/ExpenseCategorySettingsModal";
import { isMonthlyClosingPermissionError } from "@/lib/month-lock";
import {
  createSignedEvidenceUrl,
  deleteEvidenceFile,
  hasDuplicateEvidenceFile,
  uploadEvidenceForRecord
} from "@/lib/evidence-client";
import { logAuditEvent } from "@/lib/audit-client";
import {
  fallbackExpenseCategories,
  getExpenseCategoryDisplayName,
  loadExpenseCategories,
  type ExpenseCategoryRecord
} from "@/lib/expense-categories";
import { paymentMethodOptions } from "@/lib/finance-options";
import { ADMIN_EMAIL, canPerform, type AppRole } from "@/lib/permissions";

type ExpenseRecord = {
  id: string;
  store_id: string;
  date: string;
  category: string;
  amount: string | number;
  payee: string | null;
  payment_method: string | null;
  included_in_monthly_cost: boolean | null;
  note: string | null;
  evidence_file: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

type ExpenseFormState = {
  date: string;
  category: string;
  amount: string;
  payee: string;
  paymentMethod: string;
  includedInMonthlyCost: boolean;
  note: string;
};

const emptyForm: ExpenseFormState = {
  date: todayValue(),
  category: "",
  amount: "",
  payee: "",
  paymentMethod: "微信",
  includedInMonthlyCost: true,
  note: ""
};

function todayValue() {
  return new Date().toISOString().slice(0, 10);
}

function currentMonthValue() {
  return new Date().toISOString().slice(0, 7);
}

function getMonthRange(month: string) {
  const start = `${month}-01`;
  const [year, monthNumber] = month.split("-").map(Number);
  const nextMonthStart = new Date(Date.UTC(year, monthNumber, 1));
  return {
    start,
    end: nextMonthStart.toISOString().slice(0, 10)
  };
}

function getBusinessMonth(date: string) {
  return date.slice(0, 7);
}

function validateAmount(value: string) {
  return /^(0|[1-9]\d*)(\.\d{1,2})?$/.test(value);
}

export function ExpenseManager({
  currentUserId,
  currentUserEmail,
  currentRole,
  defaultStoreId,
  storeLoadError
}: {
  currentUserId: string;
  currentUserEmail: string;
  currentRole: AppRole;
  defaultStoreId: string | null;
  storeLoadError: string;
}) {
  const supabase = useMemo(() => createClient(), []);
  const canManageExpenses = canPerform(currentRole, "manageExpenses");
  const canManageExpenseCategories =
    currentUserEmail.trim().toLowerCase() === ADMIN_EMAIL;
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialMonth = searchParams.get("month") ?? currentMonthValue();
  const initialHighlightedId = searchParams.get("highlight");
  const [month, setMonth] = useState(initialMonth);
  const [highlightedId, setHighlightedId] = useState<string | null>(
    initialHighlightedId
  );
  const [expenses, setExpenses] = useState<ExpenseRecord[]>([]);
  const [expenseCategories, setExpenseCategories] = useState<
    ExpenseCategoryRecord[]
  >(fallbackExpenseCategories);
  const [form, setForm] = useState<ExpenseFormState>(emptyForm);
  const [lastNewExpenseDate, setLastNewExpenseDate] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState(storeLoadError);
  const [notice, setNotice] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isMonthLocked, setIsMonthLocked] = useState(false);
  const [evidenceFile, setEvidenceFile] = useState<File | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [isPayeeManuallyEdited, setIsPayeeManuallyEdited] = useState(false);
  const [isCategorySettingsOpen, setIsCategorySettingsOpen] = useState(false);
  const evidencePreviewUrl = useMemo(() => {
    if (!evidenceFile?.type.startsWith("image/")) {
      return "";
    }

    return URL.createObjectURL(evidenceFile);
  }, [evidenceFile]);

  useEffect(() => {
    return () => {
      if (evidencePreviewUrl) {
        URL.revokeObjectURL(evidencePreviewUrl);
      }
    };
  }, [evidencePreviewUrl]);

  async function refreshExpenseCategories() {
    try {
      const categories = await loadExpenseCategories(supabase);
      const nextCategories =
        categories.length > 0 ? categories : fallbackExpenseCategories;
      setExpenseCategories(nextCategories);
      setForm((current) => {
        if (
          editingId ||
          !current.category ||
          nextCategories.some(
            (category) =>
              category.category_key === current.category && category.is_active
          )
        ) {
          return current;
        }

        return {
          ...current,
          category: "",
          payee: isPayeeManuallyEdited ? current.payee : ""
        };
      });
    } catch (categoryError) {
      setError(
        categoryError instanceof Error
          ? `支出分类读取失败：${categoryError.message}`
          : "支出分类读取失败。"
      );
    }
  }

  async function loadExpenses() {
    setError("");
    setNotice("");
    setIsLoading(true);

    const range = getMonthRange(month);
    let query = supabase
      .from("expenses")
      .select(
        "id,store_id,date,category,amount,payee,payment_method,included_in_monthly_cost,note,evidence_file,created_by,created_at,updated_at"
      )
      .gte("date", range.start)
      .lt("date", range.end)
      .order("date", { ascending: true })
      .order("created_at", { ascending: true });

    if (defaultStoreId) {
      query = query.eq("store_id", defaultStoreId);
    }

    const lockQuery = defaultStoreId
      ? supabase
          .from("monthly_closings")
          .select("is_locked")
          .eq("store_id", defaultStoreId)
          .eq("month", range.start)
          .maybeSingle()
      : null;

    const [expenseResult, lockResult] = await Promise.all([
      query,
      lockQuery ?? Promise.resolve({ data: null, error: null })
    ]);
    setIsLoading(false);

    if (expenseResult.error) {
      setError(expenseResult.error.message);
      return;
    }

    if (lockResult.error && !isMonthlyClosingPermissionError(lockResult.error)) {
      setError(lockResult.error.message);
      return;
    }

    setIsMonthLocked(Boolean(lockResult.data?.is_locked));
    setExpenses((expenseResult.data ?? []) as ExpenseRecord[]);
  }

  useEffect(() => {
    void loadExpenses();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month, defaultStoreId]);

  useEffect(() => {
    void refreshExpenseCategories();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const nextHighlightedId = searchParams.get("highlight");
    const nextMonth = searchParams.get("month");

    if (nextMonth) {
      setMonth(nextMonth);
    }

    if (!nextHighlightedId) {
      return;
    }

    setHighlightedId(nextHighlightedId);
    window.setTimeout(() => {
      const targetId =
        window.innerWidth < 768
          ? `expense-mobile-${nextHighlightedId}`
          : `expense-${nextHighlightedId}`;

      document.getElementById(targetId)?.scrollIntoView({
        behavior: "smooth",
        block: "center"
      });
    }, 250);

    const timer = window.setTimeout(() => {
      setHighlightedId(null);
    }, 4500);

    return () => window.clearTimeout(timer);
  }, [searchParams]);

  function updateForm<K extends keyof ExpenseFormState>(
    key: K,
    value: ExpenseFormState[K]
  ) {
    if (key === "date" && !editingId && typeof value === "string" && value) {
      setLastNewExpenseDate(value);
    }
    setForm((current) => ({ ...current, [key]: value }));
  }

  function resetForm() {
    setEditingId(null);
    setEvidenceFile(null);
    setIsPayeeManuallyEdited(false);
    setFileInputKey((current) => current + 1);
    setForm({ ...emptyForm, date: lastNewExpenseDate || todayValue() });
  }

  function handleEvidenceFileChange(event: ChangeEvent<HTMLInputElement>) {
    setEvidenceFile(event.target.files?.[0] ?? null);
  }

  function clearEvidenceFile() {
    setEvidenceFile(null);
    setFileInputKey((current) => current + 1);
  }

  function startEdit(expense: ExpenseRecord) {
    if (isMonthLocked) {
      setError("当前月份已锁定，不能编辑支出记录。");
      return;
    }

    if (!canManageExpenses) {
      setError("当前账号无权编辑支出记录。");
      return;
    }

    setEditingId(expense.id);
    setIsPayeeManuallyEdited(Boolean(expense.payee));
    setForm({
      date: expense.date,
      category: expense.category,
      amount: String(expense.amount ?? ""),
      payee: expense.payee ?? "",
      paymentMethod: expense.payment_method ?? "",
      includedInMonthlyCost: Boolean(expense.included_in_monthly_cost),
      note: expense.note ?? ""
    });
    setError("");
    setNotice("");
  }

  function handleCategoryChange(category: string) {
    const defaultPayee =
      expenseCategories.find((item) => item.category_key === category)
        ?.default_payee ?? "";

    setForm((current) => ({
      ...current,
      category,
      payee: isPayeeManuallyEdited
        ? current.payee
        : defaultPayee
    }));
  }

  function handlePayeeChange(value: string) {
    setIsPayeeManuallyEdited(true);
    updateForm("payee", value);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setNotice("");

    if (!defaultStoreId) {
      setError("无法保存支出：没有可用的默认 store_id。请先确认当前用户 profile.store_id 或 stores 表数据。");
      return;
    }

    if (!currentUserId) {
      setError("无法保存支出：当前登录用户信息为空。");
      return;
    }

    if (isMonthLocked) {
      setError("当前月份已锁定，不能新增或修改支出记录。");
      return;
    }

    if (!canManageExpenses) {
      setError("当前账号无权新增或修改支出记录。");
      return;
    }

    if (!validateAmount(form.amount)) {
      setError("金额格式不正确，请输入最多两位小数的非负金额。");
      return;
    }

    if (evidenceFile) {
      const hasDuplicate = await hasDuplicateEvidenceFile({
        supabase,
        file: evidenceFile,
        storeId: defaultStoreId
      });

      if (
        hasDuplicate &&
        !window.confirm(
          "检测到可能重复的凭证文件，文件名和大小与已有凭证一致。是否仍然继续上传？"
        )
      ) {
        return;
      }
    }

    setIsSaving(true);

    const payload = {
      store_id: defaultStoreId,
      date: form.date,
      category: form.category.trim(),
      amount: form.amount,
      payee: form.payee.trim() || null,
      payment_method: form.paymentMethod.trim() || null,
      included_in_monthly_cost: form.includedInMonthlyCost,
      note: form.note.trim() || null,
      created_by: currentUserId
    };

    const result = editingId
      ? await supabase
          .from("expenses")
          .update({
            date: payload.date,
            category: payload.category,
            amount: payload.amount,
            payee: payload.payee,
            payment_method: payload.payment_method,
            included_in_monthly_cost: payload.included_in_monthly_cost,
            note: payload.note
          })
          .eq("id", editingId)
          .select("id")
          .single()
      : await supabase.from("expenses").insert(payload).select("id").single();

    if (result.error) {
      setIsSaving(false);
      setError(result.error.message);
      return;
    }

    if (evidenceFile) {
      try {
        const evidenceId = await uploadEvidenceForRecord({
          supabase,
          file: evidenceFile,
          storeId: defaultStoreId,
          userId: currentUserId,
          evidenceType: "expense",
          relatedTable: "expenses",
          relatedRecordId: result.data.id
        });
        await logAuditEvent({
          supabase,
          storeId: defaultStoreId,
          userRole: currentRole,
          action: "upload",
          targetType: "voucher",
          targetId: evidenceId,
          targetName: evidenceFile.name,
          details: { related_table: "expenses", related_record_id: result.data.id }
        });
      } catch (uploadError) {
        setIsSaving(false);
        setError(
          `支出记录已保存，但凭证上传失败：${
            uploadError instanceof Error ? uploadError.message : "未知错误"
          }`
        );
        await loadExpenses();
        return;
      }
    }

    await logAuditEvent({
      supabase,
      storeId: defaultStoreId,
      userRole: currentRole,
      action: editingId ? "update" : "create",
      targetType: "expense",
      targetId: result.data.id,
      targetName: getExpenseCategoryDisplayName(
        expenseCategories,
        payload.category
      ),
      details: {
        date: payload.date,
        category: payload.category,
        amount: payload.amount,
        payee: payload.payee,
        payment_method: payload.payment_method,
        included_in_monthly_cost: payload.included_in_monthly_cost
      }
    });

    const businessMonth = getBusinessMonth(payload.date);
    setHighlightedId(result.data.id);
    setIsSaving(false);
    setNotice(editingId ? "支出记录已更新。" : "支出记录已新增。");
    resetForm();

    if (businessMonth !== month) {
      const nextSearchParams = new URLSearchParams(searchParams.toString());
      nextSearchParams.set("month", businessMonth);
      nextSearchParams.set("highlight", result.data.id);
      router.replace(`${pathname}?${nextSearchParams.toString()}`, {
        scroll: false
      });
      setMonth(businessMonth);
    } else {
      await loadExpenses();
    }
  }

  async function handleDelete(expense: ExpenseRecord) {
    if (isMonthLocked) {
      setError("当前月份已锁定，不能删除支出记录。");
      return;
    }

    if (!canManageExpenses) {
      setError("当前账号无权删除支出记录。");
      return;
    }

    const confirmed = window.confirm(
      expense.evidence_file
        ? `此记录已关联凭证。删除记录后，关联凭证也会一并删除，是否继续？\n\n支出记录：${expense.date}「${getExpenseCategoryDisplayName(expenseCategories, expense.category)}」`
        : `确认删除 ${expense.date} 的支出记录「${getExpenseCategoryDisplayName(expenseCategories, expense.category)}」吗？`
    );

    if (!confirmed) {
      return;
    }

    setError("");
    setNotice("");

    const { error: deleteError } = await supabase
      .from("expenses")
      .delete()
      .eq("id", expense.id);

    if (deleteError) {
      setError(deleteError.message);
      return;
    }

    if (expense.evidence_file) {
      try {
        await deleteEvidenceFile(supabase, expense.evidence_file);
      } catch (evidenceDeleteError) {
        setError(
          evidenceDeleteError instanceof Error
            ? `支出记录已删除，但关联凭证清理失败：${evidenceDeleteError.message}`
            : "支出记录已删除，但关联凭证清理失败。"
        );
        await loadExpenses();
        return;
      }
    }

    await logAuditEvent({
      supabase,
      storeId: defaultStoreId,
      userRole: currentRole,
      action: "delete",
      targetType: "expense",
      targetId: expense.id,
      targetName: getExpenseCategoryDisplayName(
        expenseCategories,
        expense.category
      ),
      details: { date: expense.date, amount: expense.amount }
    });

    setNotice("支出记录已删除。");
    await loadExpenses();
  }

  async function handleViewEvidence(evidenceId: string) {
    try {
      const signedUrl = await createSignedEvidenceUrl(supabase, evidenceId);
      window.open(signedUrl, "_blank", "noopener,noreferrer");
    } catch (viewError) {
      setError(viewError instanceof Error ? viewError.message : "凭证打开失败。");
    }
  }

  const selectableExpenseCategories = expenseCategories.filter(
    (category) =>
      category.is_active ||
      (Boolean(editingId) && category.category_key === form.category)
  );

  return (
    <section>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="text-2xl font-bold text-ink">支出管理</h2>
        </div>
        {canManageExpenseCategories ? (
          <button
            type="button"
            onClick={() => setIsCategorySettingsOpen(true)}
            className="min-h-11 rounded-md border border-stone-300 bg-white px-4 py-2 text-sm font-medium text-ink transition hover:border-pine hover:text-pine"
          >
            支出分类设置
          </button>
        ) : null}
      </div>

      {error ? (
        <p className="mt-5 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
      ) : null}

      {notice ? (
        <p className="mt-5 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
          {notice}
        </p>
      ) : null}

      {isMonthLocked ? (
        <p className="mt-5 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          当前月份已锁定，支出记录只能查看，不能新增、编辑或删除。
        </p>
      ) : null}

      <div className="mt-6 grid min-w-0 gap-6 xl:grid-cols-[380px_1fr]">
        <form
          onSubmit={handleSubmit}
          className="min-w-0 rounded-xl border border-slate-200 bg-white p-5 shadow-[0_8px_24px_rgba(15,23,42,0.04)] sm:p-6"
        >
          <h3 className="text-lg font-semibold text-ink">
            {editingId ? "编辑支出" : "新增支出"}
          </h3>

          <div className="mt-5 space-y-4">
            <label className="block text-sm font-medium text-ink">
              日期
              <DateInput
                required
                value={form.date}
                disabled={isMonthLocked}
                onChange={(event) => updateForm("date", event.target.value)}
                className="mobile-expense-date-input box-border block w-full min-w-0 max-w-full rounded-md border border-stone-300 bg-white px-3 py-3 text-sm outline-none transition focus:border-pine focus:ring-2 focus:ring-pine/20 sm:py-2"
              />
            </label>

            <label className="block text-sm font-medium text-ink">
              分类
              <select
                required
                value={form.category}
                disabled={isMonthLocked}
                onChange={(event) => handleCategoryChange(event.target.value)}
                className="mt-2 w-full min-w-0 rounded-md border border-stone-300 bg-white px-3 py-3 text-sm outline-none transition focus:border-pine focus:ring-2 focus:ring-pine/20 sm:py-2"
              >
                <option value="">请选择分类</option>
                {selectableExpenseCategories.map((category) => (
                  <option
                    key={category.category_key}
                    value={category.category_key}
                  >
                    {category.display_name}
                    {!category.is_active ? "（已停用）" : ""}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-sm font-medium text-ink">
              金额
              <input
                type="text"
                required
                inputMode="decimal"
                value={form.amount}
                disabled={isMonthLocked}
                onChange={(event) => updateForm("amount", event.target.value)}
                placeholder="0.00"
                className="mt-2 w-full min-w-0 rounded-md border border-stone-300 bg-white px-3 py-3 text-sm outline-none transition focus:border-pine focus:ring-2 focus:ring-pine/20 sm:py-2"
              />
            </label>

            <label className="block text-sm font-medium text-ink">
              收款方
              <input
                type="text"
                value={form.payee}
                disabled={isMonthLocked}
                onChange={(event) => handlePayeeChange(event.target.value)}
                placeholder="例如：物业、供应商"
                className="mt-2 w-full min-w-0 rounded-md border border-stone-300 bg-white px-3 py-3 text-sm outline-none transition focus:border-pine focus:ring-2 focus:ring-pine/20 sm:py-2"
              />
            </label>

            <label className="block text-sm font-medium text-ink">
              支付方式
              <select
                value={form.paymentMethod}
                disabled={isMonthLocked}
                onChange={(event) =>
                  updateForm("paymentMethod", event.target.value)
                }
                className="mt-2 w-full min-w-0 rounded-md border border-stone-300 bg-white px-3 py-3 text-sm outline-none transition focus:border-pine focus:ring-2 focus:ring-pine/20 sm:py-2"
              >
                <option value="">请选择支付方式</option>
                {paymentMethodOptions.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-3 text-sm font-medium text-ink">
              <input
                type="checkbox"
                checked={form.includedInMonthlyCost}
                disabled={isMonthLocked}
                onChange={(event) =>
                  updateForm("includedInMonthlyCost", event.target.checked)
                }
                className="h-4 w-4 rounded border-stone-300 text-pine focus:ring-pine"
              />
              计入月度成本
            </label>

            <label className="block text-sm font-medium text-ink">
              凭证上传
              <input
                key={fileInputKey}
                type="file"
                accept="image/*,application/pdf"
                disabled={isMonthLocked}
                onChange={handleEvidenceFileChange}
                className="mt-2 block w-full min-w-0 cursor-pointer rounded-lg border border-slate-300 bg-white text-sm text-stone-700 file:mr-4 file:cursor-pointer file:border-0 file:bg-pine/10 file:px-4 file:py-3 file:text-sm file:font-semibold file:text-slateblue hover:file:bg-pine/20 sm:file:py-2"
              />
              <span className="mt-1 block text-xs font-normal text-stone-500">
                可选。支持 jpg、jpeg、png、webp 和 pdf，保存支出后自动关联。
              </span>
              {evidenceFile ? (
                <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                  {evidencePreviewUrl ? (
                    <img
                      src={evidencePreviewUrl}
                      alt="待上传凭证预览"
                      className="mb-3 h-28 w-full rounded-md object-cover"
                    />
                  ) : null}
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <span className="break-all text-xs font-normal text-stone-600">
                      {evidenceFile.name}
                    </span>
                    <button
                      type="button"
                      onClick={clearEvidenceFile}
                      className="rounded-md border border-stone-300 px-3 py-2 text-xs font-medium text-ink transition hover:border-pine hover:text-pine"
                    >
                      取消选择
                    </button>
                  </div>
                </div>
              ) : null}
            </label>

            <label className="block text-sm font-medium text-ink">
              备注
              <textarea
                value={form.note}
                disabled={isMonthLocked}
                onChange={(event) => updateForm("note", event.target.value)}
                rows={3}
                placeholder="补充支出说明"
                className="mt-2 w-full min-w-0 rounded-md border border-stone-300 bg-white px-3 py-3 text-sm outline-none transition focus:border-pine focus:ring-2 focus:ring-pine/20 sm:py-2"
              />
            </label>
          </div>

          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="submit"
              disabled={isSaving || isMonthLocked || !canManageExpenses}
              className="min-h-11 rounded-md bg-pine px-4 py-2 text-sm font-semibold text-white transition hover:bg-slateblue disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isMonthLocked
                ? "月份已锁定"
                : isSaving
                  ? "保存中..."
                  : editingId
                    ? "保存修改"
                    : "新增支出"}
            </button>
            {editingId ? (
              <button
                type="button"
                onClick={resetForm}
                className="min-h-11 rounded-md border border-stone-300 px-4 py-2 text-sm font-medium text-ink transition hover:border-pine hover:text-pine"
              >
                取消
              </button>
            ) : null}
          </div>
        </form>

        <div className="min-w-0 rounded-xl border border-slate-200 bg-white shadow-[0_8px_24px_rgba(15,23,42,0.04)] xl:flex xl:max-h-[calc(100vh-10rem)] xl:flex-col">
          <div className="flex shrink-0 items-center justify-between border-b border-stone-200 px-5 py-4">
            <div className="flex flex-wrap items-center gap-4">
              <h3 className="text-lg font-semibold text-ink">支出列表</h3>
              <label className="flex flex-wrap items-center gap-3 text-sm font-medium text-ink">
                <span className="whitespace-nowrap">显示月份：</span>
                <MonthInput
                  value={month}
                  onChange={(event) => setMonth(event.target.value)}
                />
              </label>
            </div>
            <button
              type="button"
              onClick={() => void loadExpenses()}
              className="rounded-md border border-stone-300 px-3 py-2 text-sm font-medium text-ink transition hover:border-pine hover:text-pine"
            >
              刷新
            </button>
          </div>

          <div className="hidden overflow-auto md:block xl:min-h-0 xl:flex-1">
            <table className="min-w-full divide-y divide-stone-200 text-sm">
              <thead className="sticky top-0 z-10 bg-slate-50 text-left text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">日期</th>
                  <th className="px-4 py-3 font-semibold">分类</th>
                  <th className="px-4 py-3 font-semibold">金额</th>
                  <th className="px-4 py-3 font-semibold">收款方</th>
                  <th className="px-4 py-3 font-semibold">支付方式</th>
                  <th className="px-4 py-3 font-semibold">月度成本</th>
                  <th className="px-4 py-3 font-semibold">凭证</th>
                  <th className="px-4 py-3 font-semibold">备注</th>
                  <th className="px-4 py-3 font-semibold">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {isLoading ? (
                  <tr>
                    <td className="px-4 py-6 text-stone-500" colSpan={9}>
                      正在读取支出数据...
                    </td>
                  </tr>
                ) : expenses.length === 0 ? (
                  <tr>
                    <td className="px-4 py-6 text-stone-500" colSpan={9}>
                      当前月份暂无支出记录。
                    </td>
                  </tr>
                ) : (
                  expenses.map((expense) => (
                    <tr
                      id={`expense-${expense.id}`}
                      key={expense.id}
                      className={`transition-colors ${
                        highlightedId === expense.id
                          ? "bg-pine/15 ring-2 ring-inset ring-pine/40"
                          : ""
                      }`}
                    >
                      <td className="whitespace-nowrap px-4 py-3 text-stone-700">
                        {expense.date}
                      </td>
                      <td className="px-4 py-3 font-medium text-ink">
                        {getExpenseCategoryDisplayName(
                          expenseCategories,
                          expense.category
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-stone-700">
                        {formatMoney(expense.amount)}
                      </td>
                      <td className="px-4 py-3 text-stone-700">
                        {expense.payee || "-"}
                      </td>
                      <td className="px-4 py-3 text-stone-700">
                        {expense.payment_method || "-"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-stone-700">
                        {expense.included_in_monthly_cost ? "是" : "否"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {expense.evidence_file ? (
                          <button
                            type="button"
                            onClick={() =>
                              void handleViewEvidence(expense.evidence_file!)
                            }
                            className="text-sm font-medium text-pine hover:text-ink"
                          >
                            查看凭证
                          </button>
                        ) : (
                          <span className="text-stone-400">-</span>
                        )}
                      </td>
                      <td className="min-w-48 px-4 py-3 text-stone-700">
                        {expense.note || "-"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <div className="flex gap-2">
                          {canManageExpenses ? (
                            <>
                              <button
                                type="button"
                                onClick={() => startEdit(expense)}
                                disabled={isMonthLocked}
                                className="rounded-md border border-stone-300 px-3 py-1.5 text-xs font-medium text-ink transition hover:border-pine hover:text-pine"
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDelete(expense)}
                                disabled={isMonthLocked}
                                className="rounded-md border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 transition hover:bg-red-50"
                              >
                                删除
                              </button>
                            </>
                          ) : (
                            <span className="text-stone-400">-</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="space-y-3 p-4 md:hidden">
            {isLoading ? (
              <p className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-5 text-sm text-stone-500">
                正在读取支出数据...
              </p>
            ) : expenses.length === 0 ? (
              <p className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-5 text-sm text-stone-500">
                当前月份暂无支出记录。
              </p>
            ) : (
              expenses.map((expense) => (
                <article
                  id={`expense-mobile-${expense.id}`}
                  key={expense.id}
                  className={`rounded-xl border border-slate-200 bg-white p-4 transition-colors ${
                    highlightedId === expense.id
                      ? "bg-pine/10 ring-2 ring-inset ring-pine/40"
                      : ""
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-ink">
                        {getExpenseCategoryDisplayName(
                          expenseCategories,
                          expense.category
                        )}
                      </p>
                      <p className="mt-1 text-xs text-stone-500">{expense.date}</p>
                    </div>
                    <p className="shrink-0 text-base font-bold text-ink">
                      {formatMoney(expense.amount)}
                    </p>
                  </div>

                  <dl className="mt-4 grid grid-cols-1 gap-3 text-sm">
                    <div className="flex justify-between gap-4">
                      <dt className="shrink-0 text-stone-500">支付方式</dt>
                      <dd className="break-words text-right text-stone-700">
                        {expense.payment_method || "-"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt className="shrink-0 text-stone-500">收款方</dt>
                      <dd className="break-words text-right text-stone-700">
                        {expense.payee || "-"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt className="shrink-0 text-stone-500">凭证状态</dt>
                      <dd className="text-right">
                        {expense.evidence_file ? (
                          <button
                            type="button"
                            onClick={() =>
                              void handleViewEvidence(expense.evidence_file!)
                            }
                            className="font-medium text-pine hover:text-ink"
                          >
                            已上传凭证
                          </button>
                        ) : (
                          <span className="text-stone-400">暂无凭证</span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-stone-500">备注</dt>
                      <dd className="mt-1 whitespace-pre-wrap break-words text-stone-700">
                        {expense.note || "-"}
                      </dd>
                    </div>
                  </dl>

                  {canManageExpenses ? (
                    <div className="mt-4 flex flex-wrap gap-3">
                      <button
                        type="button"
                        onClick={() => startEdit(expense)}
                        disabled={isMonthLocked}
                        className="min-h-11 rounded-md border border-stone-300 px-4 py-2 text-sm font-medium text-ink transition hover:border-pine hover:text-pine disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(expense)}
                        disabled={isMonthLocked}
                        className="min-h-11 rounded-md border border-red-200 px-4 py-2 text-sm font-medium text-red-700 transition hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        删除
                      </button>
                    </div>
                  ) : null}
                </article>
              ))
            )}
          </div>
        </div>
      </div>
      {isCategorySettingsOpen ? (
        <ExpenseCategorySettingsModal
          categories={expenseCategories}
          onClose={() => setIsCategorySettingsOpen(false)}
          onCategoriesChanged={refreshExpenseCategories}
        />
      ) : null}
    </section>
  );
}

