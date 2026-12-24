// 업데이트 화면과 왼쪽 아래 알림 카드
import type { UpdateStatus } from '../../shared/types';

const REPO = 'https://github.com/7guwol7-max/translatorinclass/releases';

export interface UpdateView {
  title: string;
  note: string;
  /** 지금 설치 버튼 */
  install: boolean;
  /** 직접 받기 버튼 (주소와 이름) */
  get: { label: string; url: string } | null;
  /** 업데이트 확인 버튼을 누를 수 있는지 */
  check: boolean;
  /** 왼쪽 아래 카드에 적을 말 (null 이면 카드를 띄우지 않는다) */
  card: string | null;
}

/** auto: 자동 업데이트를 켰는지, busy: 수업 중 */
export function updateView(s: UpdateStatus, auto: boolean, busy: boolean): UpdateView {
  const view: UpdateView = { title: '', note: '', install: false, get: null, check: true, card: null };
  switch (s.phase) {
    case 'off':
      return { ...view, title: '업데이트를 쓸 수 없어요', note: '설치판이 아닌 개발용 실행이에요.', check: false };
    case 'idle':
      return { ...view, title: '아직 확인하지 않았어요', note: auto ? '곧 새 버전이 있는지 확인해요.' : '업데이트 확인을 누르면 새 버전을 찾아요.' };
    case 'checking':
      return { ...view, title: '새 버전을 찾는 중이에요', check: false };
    case 'latest':
      return { ...view, title: '최신 버전이에요' };
    case 'waiting':
      return { ...view, title: `새 버전 ${s.version}`, note: '수업이 끝나면 받을게요.', check: false };
    case 'downloading':
      return { ...view, title: `새 버전 ${s.version} 받는 중 (${s.percent}%)`, note: '받는 동안에도 수업을 시작할 수 있어요.', check: false };
    case 'ready':
      return {
        ...view,
        title: `새 버전 ${s.version} 준비 완료`,
        note: busy
          ? `수업이 끝난 뒤 ${auto ? '프로그램을 닫으면' : '지금 설치를 누르면'} 설치돼요.`
          : auto
            ? '프로그램을 닫으면 저절로 설치돼요. 지금 설치하면 1분쯤 뒤에 다시 켜져요.'
            : '지금 설치를 누르면 설치하고 1분쯤 뒤에 다시 켜져요.',
        install: !busy,
        check: false,
        card: busy ? null : auto ? '닫으면 설치돼요' : '설치할 수 있어요',
      };
    case 'manual':
      return s.reason === 'portable'
        ? {
            ...view,
            title: `새 버전 ${s.version}`,
            note: '설치 없이 쓰는 압축판은 저절로 바뀌지 않아요. 새 압축 파일을 받아 풀어 쓰세요. 키와 설정은 그대로 남아요.',
            get: { label: '압축판 받기', url: `${REPO}/latest/download/ClassroomInterpreter-Portable-win-x64.zip` },
            card: busy ? null : '직접 받아야 해요',
          }
        : {
            ...view,
            title: `새 버전(${s.version})을 설치하지 못했어요`,
            note: '보안 프로그램이 막았을 수 있어요. 설치 파일을 직접 받아 실행해 주세요. 키와 설정은 그대로 남아요.',
            get: { label: '설치 파일 받기', url: `${REPO}/latest/download/ClassroomInterpreter-Setup.exe` },
            card: busy ? null : '저절로 설치되지 않았어요',
          };
    case 'error':
      return { ...view, title: '새 버전을 확인하지 못했어요', note: '인터넷 연결을 확인해 주세요. 학교에서 GitHub를 막았을 수도 있어요.' };
  }
}

export const releaseNotesUrl = (version: string): string => `${REPO}/tag/v${version}`;
