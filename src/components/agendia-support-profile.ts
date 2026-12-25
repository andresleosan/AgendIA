// During the migration the shared Firebase project still supports its existing channel.
export function usesWebOnlySupport() {
  const project = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();
  return Boolean(project && project !== 'sarinbotsaas');
}
