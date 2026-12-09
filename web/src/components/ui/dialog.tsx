import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Slot } from '@radix-ui/react-slot';
import { cn } from '../../lib/cn';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogClose = DialogPrimitive.Close;

const PageSurfaceContext = React.createContext(false);

/** Renders dialog body markup as a full page (e.g. inside an in-app tab); DialogTitle/Description adapt automatically. */
export function PageSurface({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <PageSurfaceContext.Provider value={true}>
      <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)] text-[var(--ink-primary)]', className)}>
        {children}
      </div>
    </PageSurfaceContext.Provider>
  );
}

export const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      'fixed inset-0 z-50 bg-black/25 backdrop-blur-[2px] nb-animate-fade',
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, ...props }, ref) => (
  <DialogPortal>
    <DialogOverlay />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        'fixed left-1/2 top-1/2 z-50 flex max-h-[86vh] w-[calc(100vw-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl bg-[var(--bg-surface)] text-[var(--ink-primary)] nb-animate-pop focus:outline-none',
        className,
      )}
      style={{ boxShadow: 'var(--shadow-peek)' }}
      {...props}
    >
      {children}
    </DialogPrimitive.Content>
  </DialogPortal>
));
DialogContent.displayName = DialogPrimitive.Content.displayName;

export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-1 border-b border-[var(--border-subtle)] px-6 py-4', className)} {...props} />;
}

export const DialogTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, asChild, ...props }, ref) => {
  const cls = cn('text-lg font-semibold tracking-tight text-[var(--ink-primary)]', className);
  if (React.useContext(PageSurfaceContext)) {
    const Comp = asChild ? Slot : 'h1';
    return <Comp ref={ref} className={cls} {...props} />;
  }
  return <DialogPrimitive.Title ref={ref} asChild={asChild} className={cls} {...props} />;
});
DialogTitle.displayName = DialogPrimitive.Title.displayName;

export const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, asChild, ...props }, ref) => {
  const cls = cn('text-xs text-[var(--ink-muted)]', className);
  if (React.useContext(PageSurfaceContext)) {
    const Comp = asChild ? Slot : 'p';
    return <Comp ref={ref} className={cls} {...props} />;
  }
  return <DialogPrimitive.Description ref={ref} asChild={asChild} className={cls} {...props} />;
});
DialogDescription.displayName = DialogPrimitive.Description.displayName;

/** Same body markup either inside a modal dialog or as a full tab page. */
export function DialogOrPage({
  asPage = false,
  open,
  onOpenChange,
  className,
  children,
}: {
  asPage?: boolean;
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: React.ReactNode;
}) {
  if (asPage) return <PageSurface>{children}</PageSurface>;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={className}>{children}</DialogContent>
    </Dialog>
  );
}
