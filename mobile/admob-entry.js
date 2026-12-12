import { Capacitor } from '@capacitor/core';
import {
  AdMob,
  AdmobConsentStatus,
  BannerAdPluginEvents,
  BannerAdPosition,
  BannerAdSize,
} from '@capacitor-community/admob';

let started = false;

async function startDiaayAdMob() {
  if (started) return;
  if (!Capacitor.isNativePlatform()) return;
  if (!Capacitor.isPluginAvailable('AdMob')) {
    console.warn('DIAAY-MA : le plugin AdMob n’est pas disponible.');
    return;
  }

  started = true;
  try {
    let consentInfo = await AdMob.requestConsentInfo();
    if (
      consentInfo.isConsentFormAvailable &&
      consentInfo.status === AdmobConsentStatus.REQUIRED
    ) {
      consentInfo = await AdMob.showConsentForm();
    }

    if (!consentInfo || consentInfo.canRequestAds !== true) {
      console.info('DIAAY-MA : annonces non demandées, consentement non obtenu.');
      started = false;
      return;
    }

    await AdMob.initialize();

    // Écouter les événements avant showBanner pour ne pas manquer le premier chargement.
    await AdMob.addListener(BannerAdPluginEvents.SizeChanged, (size) => {
      const height = Math.max(0, Number(size?.height) || 0);
      const mobileNav = document.querySelector('.mobile-nav');
      if (window.matchMedia('(max-width: 750px)').matches) {
        if (mobileNav) mobileNav.style.bottom = `${height}px`;
        document.body.style.paddingBottom = `calc(78px + ${height}px)`;
      }
    });

    await AdMob.addListener(BannerAdPluginEvents.FailedToLoad, (error) => {
      console.warn('DIAAY-MA : la bannière de test n’a pas pu être chargée :', error);
    });

    await AdMob.showBanner({
      adId: 'ca-app-pub-3940256099942544/6300978111',
      adSize: BannerAdSize.ADAPTIVE_BANNER,
      position: BannerAdPosition.BOTTOM_CENTER,
      margin: 0,
      isTesting: true,
    });
    console.info('DIAAY-MA : demande de bannière AdMob de test envoyée.');
  } catch (error) {
    started = false;
    console.warn('DIAAY-MA : AdMob indisponible, la marketplace continue normalement.', error);
  }
}

window.DiaayAdMobStart = startDiaayAdMob;
