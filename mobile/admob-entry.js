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
      console.info('DIAAY-MA : consentement requis avant les annonces.');
      started = false;
      return;
    }

    await AdMob.initialize();

    await AdMob.addListener(BannerAdPluginEvents.SizeChanged, (size) => {
      const height = Math.max(0, Number(size?.height) || 0);
      const mobileNav = document.querySelector('.mobile-nav');

      if (window.matchMedia('(max-width: 750px)').matches) {
        if (mobileNav) mobileNav.style.bottom = `${height}px`;
        document.body.style.paddingBottom = `calc(78px + ${height}px)`;
      }
    });

    await AdMob.addListener(BannerAdPluginEvents.FailedToLoad, (error) => {
      console.warn('DIAAY-MA : impossible de charger la bannière.', error);
    });

    await AdMob.showBanner({
      adId: 'ca-app-pub-2138706590689601/3887666580',
      adSize: BannerAdSize.ADAPTIVE_BANNER,
      position: BannerAdPosition.BOTTOM_CENTER,
      margin: 0,
      isTesting: false,
    });

    console.info('DIAAY-MA : demande de bannière réelle envoyée.');

  } catch (error) {
    started = false;
    console.warn(
      'DIAAY-MA : AdMob indisponible, la marketplace continue normalement.',
      error
    );
  }
}

window.DiaayAdMobStart = startDiaayAdMob;
window.addEventListener('load', startDiaayAdMob, { once: true });
