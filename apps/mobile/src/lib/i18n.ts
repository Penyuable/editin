import { getLocales } from 'expo-localization';
import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '../locales/en.json';
import id from '../locales/id.json';

/** Indonesian and English from the MVP (PRD section 5). Indonesian is the fallback for id-* locales. */
const lang = getLocales()[0]?.languageCode === 'id' ? 'id' : 'en';

const i18n = createInstance();
void i18n.use(initReactI18next).init({
  resources: { en: { translation: en }, id: { translation: id } },
  lng: lang,
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
  returnNull: false,
});

export default i18n;
