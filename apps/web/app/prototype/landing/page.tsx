import { LandingPrototype } from './LandingPrototype';

type LandingPrototypePageProps = {
  searchParams: Promise<{ variant?: string }>;
};

export default async function LandingPrototypePage({
  searchParams: query,
}: LandingPrototypePageProps): Promise<JSX.Element> {
  const searchParams = await query;
  return <LandingPrototype variant={searchParams.variant} />;
}
