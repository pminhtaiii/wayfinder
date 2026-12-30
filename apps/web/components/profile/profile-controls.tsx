import styles from '@/app/prototype/profile/profile-prototype.module.css';
import {
  type ProfileSection,
  type SelectOption,
  sectionLabels,
  sectionDescriptions,
} from './profile-fields';
import type { useTravelerProfile } from './useTravelerProfile';

function getStatusLabel(status: 'complete' | 'attention', optional = false): string {
  if (optional) {
    return 'Optional';
  }

  return status === 'complete' ? 'Complete' : 'Needs attention';
}

export function profileControls({
  validationErrors,
  updateField,
  sectionStatuses,
}: Pick<
  ReturnType<typeof useTravelerProfile>,
  'validationErrors' | 'updateField' | 'sectionStatuses'
>) {
  function renderTextField(
    section: ProfileSection,
    field: string,
    label: string,
    value: string,
    type: 'text' | 'email' | 'date' | 'tel' = 'text',
    hint?: string,
  ): JSX.Element {
    const error = validationErrors[`${section}.${field}`];

    return (
      <label className={styles.field} htmlFor={`${section}-${field}`}>
        <span className={styles.fieldLabel}>{label}</span>
        <input
          aria-describedby={
            error ? `${section}-${field}-error` : hint ? `${section}-${field}-hint` : undefined
          }
          aria-invalid={error ? true : undefined}
          className={styles.input}
          id={`${section}-${field}`}
          onChange={(event) => updateField(section, field, event.target.value)}
          type={type}
          value={value}
        />
        {error ? (
          <span className={styles.fieldError} id={`${section}-${field}-error`}>
            {error}
          </span>
        ) : null}
        {!error && hint ? (
          <span className={styles.fieldHint} id={`${section}-${field}-hint`}>
            {hint}
          </span>
        ) : null}
      </label>
    );
  }

  function renderSelectField(
    section: ProfileSection,
    field: string,
    label: string,
    value: string,
    options: SelectOption[],
  ): JSX.Element {
    const error = validationErrors[`${section}.${field}`];

    return (
      <label className={styles.field} htmlFor={`${section}-${field}`}>
        <span className={styles.fieldLabel}>{label}</span>
        <select
          aria-describedby={error ? `${section}-${field}-error` : undefined}
          aria-invalid={error ? true : undefined}
          className={styles.input}
          id={`${section}-${field}`}
          onChange={(event) => updateField(section, field, event.target.value)}
          value={value}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {error ? (
          <span className={styles.fieldError} id={`${section}-${field}-error`}>
            {error}
          </span>
        ) : null}
      </label>
    );
  }

  function renderSectionHeader(section: ProfileSection, optional = false): JSX.Element {
    const status = sectionStatuses[section];
    const statusClass = optional
      ? styles.statusComplete
      : status === 'complete'
        ? styles.statusComplete
        : styles.statusAttention;

    return (
      <div className={styles.sectionHeader}>
        <div>
          <div className={styles.sectionTitleRow}>
            <h2>{sectionLabels[section]}</h2>
            <span className={`${styles.status} ${statusClass}`}>
              {getStatusLabel(status, optional)}
            </span>
          </div>
          <p>{sectionDescriptions[section]}</p>
        </div>
      </div>
    );
  }

  return { renderTextField, renderSelectField, renderSectionHeader };
}
