export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-[60dvh] max-w-md flex-col items-center justify-center gap-3 px-4 text-center">
      <h1 className="serif text-2xl">This page does not exist</h1>
      <p className="text-sm text-muted">The link may be mistyped or out of date. Your booking, if you made one, is not affected.</p>
      <a href="/" className="text-sm font-medium text-primary underline">
        Back to the hotel
      </a>
    </main>
  );
}
