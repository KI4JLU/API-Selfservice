import * as React from 'react';
import { Label as DSLabel } from '@ki4jlu/design-system';
import { FormItem, FormLabel, FormControl, FormDescription, FormMessage } from '@ki4jlu/design-system';
import { cn } from '@/lib/utils';

/**
 * Re-export DS Label for direct use when needed.
 * Most use cases should use the Field component below.
 */
function Label({ className, ...props }: React.ComponentProps<typeof DSLabel>) {
  return <DSLabel className={cn(className)} {...props} />;
}

/** Visual marker for required fields. Hidden from screen readers; the control itself carries `required`. */
function RequiredMark() {
  return (
    <span aria-hidden="true" className="text-destructive -ml-1.5">
      *
    </span>
  );
}

/**
 * Convenience wrapper: Label + control + optional hint/error.
 * Uses DS FormItem internally for accessibility.
 */
function Field({
  label,
  hint,
  error,
  htmlFor,
  required,
  children,
  className,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  htmlFor?: string;
  required?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <FormItem error={error ? String(error) : undefined} className={className}>
      <FormLabel>
        {label}
        {required ? <RequiredMark /> : null}
      </FormLabel>
      <FormControl>{children}</FormControl>
      {hint && <FormDescription>{hint}</FormDescription>}
      {error && <FormMessage />}
    </FormItem>
  );
}

// Re-export DS form components for advanced usage
export { Label, Field, RequiredMark, FormItem, FormLabel, FormControl, FormDescription, FormMessage };
