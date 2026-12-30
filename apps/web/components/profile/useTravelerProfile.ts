import { FormEvent, useMemo, useState } from 'react';
import { ProfileRequestError, type TravelerProfileResponse } from '@/lib/profile-contract';
import { fetchBrowserProfile, updateBrowserProfile } from '@/lib/profile-browser';
import type { ProfileSection } from './profile-fields';
import { type ProfileDraft, draftToPayload, profileToDraft, validateDraft } from './profile-draft';

type SaveState = 'idle' | 'saving' | 'saved' | 'conflict' | 'error';

function getSectionStatus(values: string[], optional = false): 'complete' | 'attention' {
  if (optional) {
    return 'complete';
  }

  return values.every((value) => value.trim().length > 0) ? 'complete' : 'attention';
}

export function useTravelerProfile(initialProfile: TravelerProfileResponse) {
  const [profile, setProfile] = useState<TravelerProfileResponse>(initialProfile);
  const [draft, setDraft] = useState<ProfileDraft>(() => profileToDraft(initialProfile));
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});
  const [showPassport, setShowPassport] = useState(false);

  const sectionStatuses = useMemo<Record<ProfileSection, 'complete' | 'attention'>>(
    () => ({
      identity: getSectionStatus([
        draft.identity.givenName,
        draft.identity.familyName,
        draft.identity.dateOfBirth,
        draft.identity.gender,
        draft.identity.title,
      ]),
      contact: getSectionStatus(Object.values(draft.contact)),
      travelDocument: getSectionStatus(
        Object.values(draft.travelDocument),
        Object.values(draft.travelDocument).every((value) => value.trim().length === 0),
      ),
      preferences: getSectionStatus(Object.values(draft.preferences), true),
    }),
    [draft],
  );

  const completion = useMemo<number>(() => {
    const requiredValues = [
      draft.identity.givenName,
      draft.identity.familyName,
      draft.identity.dateOfBirth,
      draft.identity.gender,
      draft.identity.title,
      ...Object.values(draft.contact),
    ];
    const filled = requiredValues.filter((value) => value.trim().length > 0).length;
    return Math.round((filled / requiredValues.length) * 100);
  }, [draft]);

  function updateField(section: ProfileSection, field: string, value: string): void {
    setDraft((current) => ({
      ...current,
      [section]: {
        ...current[section],
        [field]: value,
      },
    }));
    setSaveState('idle');
    setErrorMessage(null);
    setValidationErrors((current) => {
      const next = { ...current };
      delete next[`${section}.${field}`];
      return next;
    });
  }

  async function reloadProfile(): Promise<void> {
    setSaveState('saving');
    setErrorMessage(null);

    try {
      const latestProfile = await fetchBrowserProfile();
      setProfile(latestProfile);
      setDraft(profileToDraft(latestProfile));
      setSaveState('idle');
      setShowPassport(false);
    } catch (error: unknown) {
      if (error instanceof ProfileRequestError && (error.status === 401 || error.status === 403)) {
        window.location.assign('/login?message=session_expired');
        return;
      }
      setSaveState('error');
      setErrorMessage('We could not reload the latest profile. Please try again.');
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const errors = validateDraft(draft);

    if (Object.keys(errors).length > 0) {
      setValidationErrors(errors);
      setSaveState('error');
      setErrorMessage('Complete the highlighted fields before saving.');
      return;
    }

    setSaveState('saving');
    setErrorMessage(null);

    try {
      const updatedProfile = await updateBrowserProfile(draftToPayload(draft, profile.revision));
      setProfile(updatedProfile);
      setDraft(profileToDraft(updatedProfile));
      setSaveState('saved');
      setValidationErrors({});
      setShowPassport(false);
    } catch (error: unknown) {
      if (error instanceof ProfileRequestError && (error.status === 401 || error.status === 403)) {
        window.location.assign('/login?message=session_expired');
        return;
      }

      if (error instanceof ProfileRequestError && error.status === 409) {
        setSaveState('conflict');
        setErrorMessage(
          'This profile changed in another tab. Reload the latest version before saving again.',
        );
        return;
      }

      setSaveState('error');
      setErrorMessage(
        error instanceof ProfileRequestError
          ? error.message
          : 'We could not save your profile. Please try again.',
      );
    }
  }

  function handleReset(): void {
    setDraft(profileToDraft(profile));
    setSaveState('idle');
    setErrorMessage(null);
    setValidationErrors({});
    setShowPassport(false);
  }

  return {
    profile,
    draft,
    saveState,
    errorMessage,
    validationErrors,
    showPassport,
    setShowPassport,
    completion,
    sectionStatuses,
    updateField,
    reloadProfile,
    handleSave,
    handleReset,
  };
}
