// The New issue dialog (MET-311): title, description, milestone and priority, opened from
// the board toolbar or the command palette. It sends no state, so the issue starts in
// Backlog and stays out of the Ready queue. A 400 invalid_body with fields shows inline on
// the matching field; any other error is a toast. The input stays on an error.
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { createIssue, IdempotencyKeys, writeFailure } from "../../lib/issue-writes.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { toast } from "../ui/toast.tsx";

const PRIORITIES: ReadonlyArray<[number, string]> = [
  [0, "None"],
  [1, "Urgent"],
  [2, "High"],
  [3, "Medium"],
  [4, "Low"],
];

const EMPTY = { title: "", description: "", milestone: "" };

export function NewIssueDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
}) {
  const [form, setForm] = useState(EMPTY);
  const [priority, setPriority] = useState(0);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const keys = useRef(new IdempotencyKeys()).current;

  const close = (next: boolean) => {
    if (!next) {
      setForm(EMPTY);
      setPriority(0);
      setFields({});
    }
    onOpenChange(next);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    const local: Record<string, string> = {};
    const title = form.title.trim();
    if (title === "") local.title = "Give the issue a title.";
    else if (title.length > 255) local.title = "The title is at most 255 characters.";
    setFields(local);
    if (local.title !== undefined) return;
    setSending(true);
    try {
      const issue = await createIssue(
        {
          title,
          ...(form.description.trim() === "" ? {} : { description: form.description }),
          ...(form.milestone.trim() === "" ? {} : { milestone: form.milestone.trim() }),
          ...(priority === 0 ? {} : { priority }),
        },
        keys,
      );
      close(false);
      toast.add({
        type: "success",
        title: `Created ${issue.key}`,
        description: "It starts in Backlog.",
      });
    } catch (error) {
      const failure = writeFailure(error);
      if (failure.code === "invalid_body" && failure.fields) {
        setFields(failure.fields);
      } else {
        toast.add({
          type: "error",
          title: "The issue did not save",
          description: `${failure.code}: ${failure.message}`,
        });
      }
    } finally {
      setSending(false);
    }
  };

  const field = (name: keyof typeof EMPTY, label: string, control: ReactNode) => (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={`new-issue-${name}`}>{label}</Label>
      {control}
      {fields[name] !== undefined && (
        <p className="text-destructive-foreground text-xs" role="alert">
          {fields[name]}
        </p>
      )}
    </div>
  );

  return (
    <Dialog onOpenChange={close} open={open}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New issue</DialogTitle>
          <DialogDescription>
            It starts in Backlog. Move it to Ready when it should run.
          </DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 flex-col gap-3 px-5 pb-1" onSubmit={submit}>
          {field(
            "title",
            "Title",
            <Input
              aria-invalid={fields.title !== undefined}
              id="new-issue-title"
              maxLength={255}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              required
              value={form.title}
            />,
          )}
          {field(
            "description",
            "Description",
            <textarea
              aria-invalid={fields.description !== undefined}
              className="min-h-24 w-full resize-y rounded-lg border border-input bg-background px-2.5 py-2 text-sm text-foreground shadow-xs/5 outline-none transition-[border-color,box-shadow] duration-(--dur-hover) ease-(--ease-out) placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 dark:bg-input/32"
              id="new-issue-description"
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              placeholder="Markdown works."
              value={form.description}
            />,
          )}
          {field(
            "milestone",
            "Milestone",
            <Input
              aria-invalid={fields.milestone !== undefined}
              id="new-issue-milestone"
              onChange={(e) => setForm((f) => ({ ...f, milestone: e.target.value }))}
              placeholder="Optional, by name"
              value={form.milestone}
            />,
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-issue-priority">Priority</Label>
            <Select onValueChange={(value) => setPriority(Number(value))} value={String(priority)}>
              <SelectTrigger id="new-issue-priority">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRIORITIES.map(([value, label]) => (
                  <SelectItem key={value} value={String(value)}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button size="sm" variant="ghost" onClick={() => close(false)} type="button">
              Cancel
            </Button>
            <Button disabled={sending} size="sm" type="submit">
              Create issue
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
