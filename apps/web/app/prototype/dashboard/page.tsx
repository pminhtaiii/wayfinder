import { DashboardPrototype } from './DashboardPrototype';

interface PageProps {
  searchParams?: Promise<{
    variant?: string;
  }>;
}

export default async function PrototypeDashboardPage({ searchParams: query }: PageProps): Promise<JSX.Element> {
  const searchParams = await query;
  const variant = searchParams?.variant;

  return <DashboardPrototype initialVariant={variant} />;
}
