import Nav from '../../components/Nav.tsx';
import WatchlistTable from '../../components/WatchlistTable.tsx';

export const dynamic = 'force-dynamic';

export default function WatchlistPage() {
  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <Nav current="/watchlist" />
      <header className="mb-6">
        <div className="meta-label mb-1">CRYPTO WATCHLIST</div>
        <h1 className="text-2xl font-bold text-neutral-50">币价观察表</h1>
        <p className="text-sm text-neutral-500 mt-1">
          按类型分类 · 每天中午 12 点更新判断与同类推荐 · 价格实时
        </p>
      </header>
      <WatchlistTable />
    </main>
  );
}
