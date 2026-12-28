// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./NanoV2Base.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

contract NanoSocialFiV2 is NanoV2Base {
    using SafeERC20 for IERC20;
    uint256 public constant LAUNCH_FEE_USD=2e18;
    uint256 public constant TOURNAMENT_ENTRY_USD=5e18;
    uint256 public constant TOURNAMENT_FEE_BPS=1000;
    uint256 public constant SIGNAL_FEE_BPS=1500;
    uint256 public constant OTC_FEE_BPS=50;
    uint256 public constant STREAM_FEE_BPS=25;
    uint256 public nextLaunchId=1;
    uint256 public nextTournamentId=1;
    uint256 public nextStreamId=1;
    struct Launch { address creator; bytes32 externalRef; uint64 createdAt; }
    struct Tournament { address organizer; uint256 prizePool; uint32 entrants; bool closed; }
    struct Stream { address payer; address payee; address token; uint128 total; uint128 withdrawn; uint64 start; uint64 end; }
    struct OtcEscrow { address buyer; address seller; address token; uint256 tokenAmount; uint256 quoteAmount; bool released; }
    mapping(uint256=>Launch) public launches;
    mapping(uint256=>Tournament) public tournaments;
    mapping(uint256=>Stream) public streams;
    mapping(uint256=>OtcEscrow) public otcEscrows;
    mapping(uint256=>mapping(address=>uint64)) public signalAccessUntil;
    mapping(uint256=>address) public signalRoomProvider;
    uint256 public nextOtcId=1;

    event SocialLaunchCreated(uint256 indexed id,address indexed creator,bytes32 externalRef);
    event TournamentCreated(uint256 indexed id,address indexed organizer);
    event TournamentJoined(uint256 indexed id,address indexed entrant,uint256 netPrizeContribution,uint256 fee);
    event SignalRoomCreated(uint256 indexed roomId,address indexed provider);
    event SignalSubscribed(uint256 indexed roomId,address indexed subscriber,uint64 validUntil,uint256 fee);
    event OtcOpened(uint256 indexed id,address indexed buyer,address indexed seller,uint256 quoteAmount,uint256 tokenAmount);
    event OtcReleased(uint256 indexed id,address indexed buyer,address indexed seller);
    event StreamCreated(uint256 indexed id,address indexed payer,address indexed payee,uint256 amount,uint64 end);
    event StreamWithdrawn(uint256 indexed id,address indexed payee,uint256 amount);

    constructor(address treasury_,address stablecoin_,uint8 stableDecimals_) NanoV2Base(treasury_,stablecoin_,stableDecimals_) {}

    // Module 1: bridge social launches with a fixed USD 2 fee.
    function createSocialLaunch(bytes32 externalRef) external nonReentrant returns(uint256 id) {
        require(externalRef!=bytes32(0),"LAUNCH_REF"); _collectUsd(msg.sender,LAUNCH_FEE_USD,treasury);
        id=nextLaunchId++; launches[id]=Launch(msg.sender,externalRef,uint64(block.timestamp));
        emit SocialLaunchCreated(id,msg.sender,externalRef);
    }
    // Module 2: tournament entry is USD 5; 10% protocol fee, 90% goes to prize pool.
    function createTournament() external returns(uint256 id) {
        id=nextTournamentId++; tournaments[id]=Tournament(msg.sender,0,0,false); emit TournamentCreated(id,msg.sender);
    }
    function joinTournament(uint256 id) external nonReentrant {
        Tournament storage t=tournaments[id]; require(t.organizer!=address(0)&&!t.closed&&msg.sender!=t.organizer,"TOURNAMENT_STATE");
        uint256 fee=Math.mulDiv(_usd(TOURNAMENT_ENTRY_USD),TOURNAMENT_FEE_BPS,BPS);
        uint256 net=_usd(TOURNAMENT_ENTRY_USD)-fee;
        stablecoin.safeTransferFrom(msg.sender,address(this),_usd(TOURNAMENT_ENTRY_USD));
        stablecoin.safeTransfer(treasury,fee); t.prizePool+=net; t.entrants++;
        emit TournamentJoined(id,msg.sender,net,fee);
    }
    function closeTournament(uint256 id,address winner) external nonReentrant {
        Tournament storage t=tournaments[id]; require(t.organizer==msg.sender&&!t.closed&&winner!=address(0)&&t.entrants>0,"TOURNAMENT_CLOSE");
        t.closed=true; stablecoin.safeTransfer(winner,t.prizePool);
    }
    // Module 3: signal room access with 15% subscription fee.
    function createSignalRoom(uint256 roomId) external {
        require(roomId>0&&signalRoomProvider[roomId]==address(0),"ROOM_EXISTS");
        signalRoomProvider[roomId]=msg.sender; emit SignalRoomCreated(roomId,msg.sender);
    }
    function subscribeSignalRoom(uint256 roomId,uint64 duration,uint256 priceUsd) external nonReentrant {
        address provider=signalRoomProvider[roomId];
        require(provider!=address(0)&&duration>0&&duration<=365 days&&priceUsd>0,"SIGNAL_ARGS");
        uint256 total=_usd(priceUsd); uint256 fee=Math.mulDiv(total,SIGNAL_FEE_BPS,BPS);
        stablecoin.safeTransferFrom(msg.sender,address(this),total);
        stablecoin.safeTransfer(treasury,fee);
        stablecoin.safeTransfer(provider,total-fee);
        uint64 start=signalAccessUntil[roomId][msg.sender]>block.timestamp?signalAccessUntil[roomId][msg.sender]:uint64(block.timestamp);
        uint64 until=start+duration; signalAccessUntil[roomId][msg.sender]=until;
        emit SignalSubscribed(roomId,msg.sender,until,fee);
    }
    // Module 4: bilateral OTC escrow; 0.50% fee is charged on both the quote and token legs.
    function openOtcEscrow(address seller,address token,uint256 tokenAmount,uint256 quoteAmount) external nonReentrant returns(uint256 id) {
        require(seller!=address(0)&&seller!=msg.sender&&token.code.length>0&&tokenAmount>0&&quoteAmount>0,"OTC_ARGS");
        stablecoin.safeTransferFrom(msg.sender,address(this),quoteAmount);
        IERC20(token).safeTransferFrom(seller,address(this),tokenAmount);
        id=nextOtcId++; otcEscrows[id]=OtcEscrow(msg.sender,seller,token,tokenAmount,quoteAmount,false);
        emit OtcOpened(id,msg.sender,seller,quoteAmount,tokenAmount);
    }
    function releaseOtcEscrow(uint256 id) external nonReentrant {
        OtcEscrow storage e=otcEscrows[id]; require(e.buyer==msg.sender&&!e.released,"OTC_RELEASE");
        e.released=true;
        uint256 buyerFee=Math.mulDiv(e.quoteAmount,OTC_FEE_BPS,BPS);
        uint256 sellerFee=Math.mulDiv(e.tokenAmount,OTC_FEE_BPS,BPS);
        stablecoin.safeTransfer(treasury,buyerFee);
        stablecoin.safeTransfer(e.seller,e.quoteAmount-buyerFee);
        IERC20(e.token).safeTransfer(treasury,sellerFee);
        IERC20(e.token).safeTransfer(e.buyer,e.tokenAmount-sellerFee);
        emit OtcReleased(id,e.buyer,e.seller);
    }
    // Module 5: linear payment streams with 0.25% upfront fee.
    function createPaymentStream(address payee,address token,uint128 amount,uint64 start,uint64 end) external nonReentrant returns(uint256 id) {
        require(payee!=address(0)&&payee!=msg.sender&&token.code.length>0&&amount>0&&start>=block.timestamp&&end>start,"STREAM_ARGS");
        uint256 fee=Math.mulDiv(amount,STREAM_FEE_BPS,BPS);
        IERC20(token).safeTransferFrom(msg.sender,address(this),amount);
        if(fee>0) IERC20(token).safeTransfer(treasury,fee);
        id=nextStreamId++; streams[id]=Stream(msg.sender,payee,token,uint128(amount-fee),0,start,end);
        emit StreamCreated(id,msg.sender,payee,amount-fee,end);
    }
    function withdrawStream(uint256 id) external nonReentrant returns(uint256 amount) {
        Stream storage s=streams[id]; require(s.payee==msg.sender,"STREAM_PAYEE");
        uint256 nowTs=block.timestamp<s.start?s.start:block.timestamp;
        uint256 vested=nowTs>=s.end?s.total:Math.mulDiv(s.total,nowTs-s.start,s.end-s.start);
        amount=vested-s.withdrawn; require(amount>0,"NOTHING_VESTED");
        s.withdrawn+=uint128(amount); IERC20(s.token).safeTransfer(msg.sender,amount);
        emit StreamWithdrawn(id,msg.sender,amount);
    }
}
