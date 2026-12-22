/** Form control for one custom field of a content type. */
import type { FieldDef } from '@masterpress/shared/content';
import { Field, Input, Select, Textarea } from '../components/ui';

export function FieldInput({
  f,
  value,
  onChange,
}: {
  f: FieldDef;
  value: string;
  onChange: (v: string) => void;
}) {
  const id = `field-${f.name}`;
  const label = f.required ? `${f.label} *` : f.label;
  const common = { id, value, onChange: (e: { target: { value: string } }) => onChange(e.target.value) };
  switch (f.type) {
    case 'textarea':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Textarea rows={3} {...common} />
        </Field>
      );
    case 'number':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="number" min={f.min} max={f.max} step={f.integer ? 1 : 'any'} {...common} />
        </Field>
      );
    case 'select':
      if (f.multiple) {
        const sel: string[] = value ? (JSON.parse(value) as string[]) : [];
        return (
          <Field label={label} id={id} hint={f.instructions}>
            <Select
              id={id}
              multiple
              value={sel}
              onChange={(e) => onChange(JSON.stringify([...e.target.selectedOptions].map((o) => o.value)))}
              className="h-auto"
            >
              {f.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
        );
      }
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Select {...common}>
            <option value="">—</option>
            {f.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
      );
    case 'checkbox':
      return (
        <label className="inline-flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={value === '1'}
            onChange={(e) => onChange(e.target.checked ? '1' : '0')}
          />{' '}
          {label}
        </label>
      );
    case 'date':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="date" {...common} />
        </Field>
      );
    case 'datetime':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="datetime-local" {...common} />
        </Field>
      );
    case 'color':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="color" {...common} value={value || '#000000'} />
        </Field>
      );
    case 'url':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="url" {...common} />
        </Field>
      );
    case 'email':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="email" {...common} />
        </Field>
      );
    case 'image':
      return (
        <Field label={label} id={id} hint="media id">
          <Input inputMode="numeric" {...common} />
        </Field>
      );
    case 'relationship':
      return (
        <Field label={label} id={id} hint="JSON array of post ids, e.g. [12, 34]">
          <Input {...common} />
        </Field>
      );
    default:
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input {...common} />
        </Field>
      );
  }
}
